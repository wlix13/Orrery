// Package mongo is the optional MongoDB storage backend, selected by a
// mongodb:// URI. It is a document-model mirror of the sqlite package:
// same collections-as-tables layout, same bucket math, same query
// semantics - see sqlite's package doc for the shared design rationale.
//
// MongoDB standalone deployments (the expected topology here) do not
// support multi-document transactions, so writes that touch several
// collections are done as an ORDERED sequence of best-effort operations
// rather than one atomic transaction. Each write step documents the
// crash-consistency trade-off it accepts.
//
// Named migrations recorded in schema_migrations run once on Open (see migrate).
// Rollback across retired_at schema unsupported: old binary neither clears nor
// refreshes stamps, re-upgrade can delete freshly retired nodes.
package mongo

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/wlix13/orrery/collector/internal/store"
)

// Store is the MongoDB-backed implementation of store.Store.
type Store struct {
	client *mongo.Client
	db     *mongo.Database

	nodes            *mongo.Collection
	countersLast     *mongo.Collection
	trafficMinute    *mongo.Collection
	trafficHour      *mongo.Collection
	onlineUserMinute *mongo.Collection
	onlineUserHour   *mongo.Collection
	onlineCurrent    *mongo.Collection
	schemaMigrations *mongo.Collection
	registryMu       sync.Mutex
}

var _ store.Store = (*Store)(nil)

// Open connects to a MongoDB server, verifies reachability with a bounded
// ping, and ensures all collection indexes exist. The database name is
// taken from the URI's path component (e.g. "mongodb://host/orrery"),
// defaulting to "orrery" when the URI carries none.
func Open(ctx context.Context, uri string) (*Store, error) {
	client, err := mongo.Connect(options.Client().ApplyURI(uri))
	if err != nil {
		return nil, fmt.Errorf("connect: %w", err)
	}

	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	if err := client.Ping(pingCtx, nil); err != nil {
		_ = client.Disconnect(context.Background())
		return nil, fmt.Errorf("ping: %w", err)
	}

	db := client.Database(dbNameFromURI(uri))

	s := &Store{
		client:           client,
		db:               db,
		nodes:            db.Collection("nodes"),
		countersLast:     db.Collection("counters_last"),
		trafficMinute:    db.Collection("traffic_minute"),
		trafficHour:      db.Collection("traffic_hour"),
		onlineUserMinute: db.Collection("online_user_minute"),
		onlineUserHour:   db.Collection("online_user_hour"),
		onlineCurrent:    db.Collection("online_current"),
		schemaMigrations: db.Collection("schema_migrations"),
	}

	if err := s.ensureIndexes(ctx); err != nil {
		_ = client.Disconnect(context.Background())
		return nil, fmt.Errorf("ensure indexes: %w", err)
	}

	if err := s.migrate(ctx); err != nil {
		_ = client.Disconnect(context.Background())
		return nil, fmt.Errorf("migrate: %w", err)
	}

	return s, nil
}

// migration is named, ordered schema/data change recorded in
// schema_migrations once applied. Runs must stay idempotent: concurrent
// starters can both execute before either records, duplicate record insert
// then ignored.
type migration struct {
	run  func(ctx context.Context, db *mongo.Database) error
	name string
}

// migrations is schema history, applied by Open in order past recorded
// names. Append only, never edit shipped entries.
var migrations = []migration{
	{
		// Legacy retired rows carry no retired_at: stamp upgrade time for full grace window, not deletion on first sweep.
		name: "retired_at_backfill",
		run: func(ctx context.Context, db *mongo.Database) error {
			_, err := db.Collection("nodes").UpdateMany(ctx,
				bson.D{{Key: "retired", Value: true}, {Key: "retired_at", Value: bson.D{{Key: "$exists", Value: false}}}},
				bson.D{{Key: "$set", Value: bson.D{{Key: "retired_at", Value: time.Now().Unix()}}}})

			return err
		},
	},
}

// migrate applies pending migrations in order and records each in schema_migrations, so backfills run once instead of every Open.
func (s *Store) migrate(ctx context.Context) error {
	cur, err := s.schemaMigrations.Find(ctx, bson.D{},
		options.Find().SetProjection(bson.D{{Key: "_id", Value: 1}}))
	if err != nil {
		return err
	}

	applied := map[string]bool{}

	for cur.Next(ctx) {
		var doc struct {
			Key string `bson:"_id"`
		}

		if err := cur.Decode(&doc); err != nil {
			_ = cur.Close(ctx)
			return err
		}

		applied[doc.Key] = true
	}

	if err := cur.Err(); err != nil {
		_ = cur.Close(ctx)
		return err
	}

	if err := cur.Close(ctx); err != nil {
		return err
	}

	for _, m := range migrations {
		if applied[m.name] {
			continue
		}

		if err := m.run(ctx, s.db); err != nil {
			return fmt.Errorf("migration %s: %w", m.name, err)
		}

		// Duplicate key: concurrent starter recorded first, run above stayed idempotent, nothing lost.
		if _, err := s.schemaMigrations.InsertOne(ctx, bson.D{
			{Key: "_id", Value: m.name},
			{Key: "applied_at", Value: time.Now().Unix()},
		}); err != nil && !mongo.IsDuplicateKeyError(err) {
			return fmt.Errorf("record migration %s: %w", m.name, err)
		}
	}

	return nil
}

func dbNameFromURI(uri string) string {
	u, err := url.Parse(uri)
	if err != nil {
		return "orrery"
	}

	name := strings.Trim(u.Path, "/")
	if name == "" {
		return "orrery"
	}

	return name
}

// Close disconnects the underlying client.
func (s *Store) Close() error {
	return s.client.Disconnect(context.Background())
}

// DropDatabase drops the backing database. It is an administrative helper
// for tests (fresh-store-per-run cleanup); it is not part of the
// store.Store contract.
func (s *Store) DropDatabase(ctx context.Context) error {
	return s.db.Drop(ctx)
}

// ensureIndexes creates every index used by the query layer. CreateMany is
// idempotent: re-running it against an already-indexed collection with the
// same key/option spec is a no-op.
func (s *Store) ensureIndexes(ctx context.Context) error {
	unique := options.Index().SetUnique(true)

	specs := []struct {
		coll   *mongo.Collection
		models []mongo.IndexModel
	}{
		{s.countersLast, []mongo.IndexModel{
			{Keys: bson.D{{Key: "node_key", Value: 1}, {Key: "name", Value: 1}}, Options: unique},
		}},
		{s.trafficMinute, trafficIndexes()},
		{s.trafficHour, trafficIndexes()},
		{s.onlineUserMinute, onlinePresenceIndexes()},
		{s.onlineUserHour, onlinePresenceIndexes()},
		{s.onlineCurrent, []mongo.IndexModel{
			{
				Keys:    bson.D{{Key: "node_key", Value: 1}, {Key: "email", Value: 1}, {Key: "ip", Value: 1}},
				Options: unique,
			},
		}},
	}

	for _, spec := range specs {
		if _, err := spec.coll.Indexes().CreateMany(ctx, spec.models); err != nil {
			return fmt.Errorf("create indexes on %s: %w", spec.coll.Name(), err)
		}
	}

	return nil
}

func trafficIndexes() []mongo.IndexModel {
	return []mongo.IndexModel{
		{
			Keys: bson.D{
				{Key: "bucket", Value: 1}, {Key: "node_key", Value: 1},
				{Key: "kind", Value: 1}, {Key: "entity", Value: 1}, {Key: "dir", Value: 1},
			},
			Options: options.Index().SetUnique(true),
		},
		{Keys: bson.D{{Key: "kind", Value: 1}, {Key: "entity", Value: 1}, {Key: "bucket", Value: 1}}},
	}
}

func onlinePresenceIndexes() []mongo.IndexModel {
	return []mongo.IndexModel{
		{
			Keys: bson.D{
				{Key: "bucket", Value: 1}, {Key: "node_key", Value: 1}, {Key: "email", Value: 1},
			},
			Options: options.Index().SetUnique(true),
		},
	}
}

// nodeDoc mirrors the "nodes" table: _id is the node key.
type nodeDoc struct {
	Key          string `bson:"_id"`
	Fleet        string `bson:"fleet"`
	ID           string `bson:"id"`
	Region       string `bson:"region"`
	Type         string `bson:"type"`
	Hostname     string `bson:"hostname"`
	Collect      string `bson:"collect"`
	LastErr      string `bson:"last_err"`
	LastOK       int64  `bson:"last_ok"`
	LastErrTS    int64  `bson:"last_err_ts"`
	UptimeS      int64  `bson:"uptime_s"`
	NumGoroutine int64  `bson:"num_goroutine"`
	AllocBytes   int64  `bson:"alloc_bytes"`
	SysBytes     int64  `bson:"sys_bytes"`
	NumGC        int64  `bson:"num_gc"`
	RetiredAt    int64  `bson:"retired_at"`
	Retired      bool   `bson:"retired"`
}

func (d nodeDoc) node() store.Node {
	return store.Node{
		Key: d.Key, Fleet: d.Fleet, ID: d.ID, Region: d.Region,
		Type: d.Type, Hostname: d.Hostname, Collect: d.Collect,
	}
}

// counterDoc mirrors "counters_last".
type counterDoc struct {
	NodeKey string `bson:"node_key"`
	Name    string `bson:"name"`
	Value   int64  `bson:"value"`
	TS      int64  `bson:"ts"`
}

// onlineCurrentDoc mirrors "online_current".
type onlineCurrentDoc struct {
	NodeKey  string `bson:"node_key"`
	Email    string `bson:"email"`
	IP       string `bson:"ip"`
	LastSeen int64  `bson:"last_seen"`
}

// RegisterNodes reconciles nodes collection with configured set.
// Listed nodes upsert, every other row flips to retired with retirement
// timestamp, online snapshots stay only for nodes polled at collect: full.
func (s *Store) RegisterNodes(ctx context.Context, nodes []store.Node) error {
	s.registryMu.Lock()
	defer s.registryMu.Unlock()

	keys := make([]string, 0, len(nodes))
	full := make([]string, 0, len(nodes))
	models := make([]mongo.WriteModel, 0, len(nodes))

	for _, n := range nodes {
		keys = append(keys, n.Key)

		if n.Collect == "full" {
			full = append(full, n.Key)
		}

		set := bson.D{
			{Key: "fleet", Value: n.Fleet}, {Key: "id", Value: n.ID}, {Key: "region", Value: n.Region},
			{Key: "type", Value: n.Type}, {Key: "hostname", Value: n.Hostname}, {Key: "collect", Value: n.Collect},
			{Key: "retired", Value: false}, {Key: "retired_at", Value: 0},
		}
		models = append(models, mongo.NewUpdateOneModel().
			SetFilter(bson.D{{Key: "_id", Value: n.Key}}).
			SetUpdate(bson.D{{Key: "$set", Value: set}}).
			SetUpsert(true))
	}

	// No transaction, so retire runs last: a failed call never leaves a retired node with a live poller.
	if _, err := s.onlineCurrent.DeleteMany(ctx, bson.D{{Key: "node_key", Value: bson.D{{Key: "$nin", Value: full}}}}); err != nil {
		return fmt.Errorf("prune online_current: %w", err)
	}

	if len(models) > 0 {
		if _, err := s.nodes.BulkWrite(ctx, models); err != nil {
			return fmt.Errorf("upsert nodes: %w", err)
		}
	}

	// Already-retired rows keep original stamp: window runs from first retirement, not latest reload.
	if _, err := s.nodes.UpdateMany(ctx,
		bson.D{{Key: "_id", Value: bson.D{{Key: "$nin", Value: keys}}}, {Key: "retired", Value: bson.D{{Key: "$ne", Value: true}}}},
		bson.D{{Key: "$set", Value: bson.D{{Key: "retired", Value: true}, {Key: "retired_at", Value: time.Now().Unix()}}}}); err != nil {
		return fmt.Errorf("retire nodes: %w", err)
	}

	return nil
}

// LastCounters loads the delta base for a node (used once per poller start).
func (s *Store) LastCounters(ctx context.Context, nodeKey string) (map[string]int64, error) {
	cur, err := s.countersLast.Find(ctx, bson.D{{Key: "node_key", Value: nodeKey}},
		options.Find().SetProjection(bson.D{{Key: "name", Value: 1}, {Key: "value", Value: 1}}))
	if err != nil {
		return nil, err
	}

	defer func() { _ = cur.Close(ctx) }()

	out := map[string]int64{}

	for cur.Next(ctx) {
		var doc struct {
			Name  string `bson:"name"`
			Value int64  `bson:"value"`
		}

		if err := cur.Decode(&doc); err != nil {
			return nil, err
		}

		out[doc.Name] = doc.Value
	}

	return out, cur.Err()
}

// MarkNodeError records a failed poll without touching traffic data. A
// missing node is a silent no-op, matching sqlite's UPDATE semantics.
func (s *Store) MarkNodeError(ctx context.Context, nodeKey, msg string, ts time.Time) error {
	if len(msg) > 500 {
		msg = msg[:500]
	}

	_, err := s.nodes.UpdateOne(ctx, bson.D{{Key: "_id", Value: nodeKey}}, bson.D{{Key: "$set", Value: bson.D{
		{Key: "last_err", Value: msg}, {Key: "last_err_ts", Value: ts.Unix()},
	}}})

	return err
}

// Retention deletes buckets older than configured windows and nodes retired past retired window, with all their data.
func (s *Store) Retention(ctx context.Context, minute, hour, retiredWindow time.Duration) error {
	now := time.Now().Unix()

	windows := []struct {
		coll   *mongo.Collection
		cutoff int64
	}{
		{s.trafficMinute, now - int64(minute.Seconds())},
		{s.onlineUserMinute, now - int64(minute.Seconds())},
		{s.trafficHour, now - int64(hour.Seconds())},
		{s.onlineUserHour, now - int64(hour.Seconds())},
	}

	for _, w := range windows {
		filter := bson.D{{Key: "bucket", Value: bson.D{{Key: "$lt", Value: w.cutoff}}}}
		if _, err := w.coll.DeleteMany(ctx, filter); err != nil {
			return fmt.Errorf("retention %s: %w", w.coll.Name(), err)
		}
	}

	// Self-heal retirement stamps: rows retired without one (rollback binary
	// writes) get grace from now instead of skip forever.
	if _, err := s.nodes.UpdateMany(ctx,
		bson.D{{Key: "retired", Value: true}, {Key: "$or", Value: bson.A{
			bson.D{{Key: "retired_at", Value: bson.D{{Key: "$exists", Value: false}}}},
			bson.D{{Key: "retired_at", Value: 0}},
		}}},
		bson.D{{Key: "$set", Value: bson.D{{Key: "retired_at", Value: now}}}}); err != nil {
		return fmt.Errorf("retention nodes: %w", err)
	}

	// Node cleanup: retired past window. retired_at>0 guard skips rows self-heal missed until next sweep.
	cutoff := now - int64(retiredWindow.Seconds())

	cur, err := s.nodes.Find(ctx,
		bson.D{{Key: "retired", Value: true}, {Key: "retired_at", Value: bson.D{{Key: "$gt", Value: 0}, {Key: "$lte", Value: cutoff}}}},
		options.Find().SetProjection(bson.D{{Key: "_id", Value: 1}}))
	if err != nil {
		return fmt.Errorf("retention nodes: %w", err)
	}

	var keys []string

	for cur.Next(ctx) {
		var doc struct {
			Key string `bson:"_id"`
		}

		if err := cur.Decode(&doc); err != nil {
			_ = cur.Close(ctx)
			return fmt.Errorf("retention nodes: %w", err)
		}

		keys = append(keys, doc.Key)
	}

	if err := cur.Err(); err != nil {
		_ = cur.Close(ctx)
		return fmt.Errorf("retention nodes: %w", err)
	}

	if err := cur.Close(ctx); err != nil {
		return fmt.Errorf("retention nodes: %w", err)
	}

	for _, k := range keys {
		if _, err := s.deleteNode(ctx, k, cutoff); err != nil {
			return fmt.Errorf("retention node %s: %w", k, err)
		}
	}

	return nil
}

// deleteNode removes retired node row and all its data when retirement stamp
// sits at or before cutoff. Active, unknown or post-cutoff key is no-op.
// No transaction, so node row goes last: failed call leaves row behind,
// sweep finishes erasure once window elapses. Registry mutex plus guard
// close in-process re-list race. Cross-process purge window remains.
func (s *Store) deleteNode(ctx context.Context, nodeKey string, cutoff int64) (bool, error) {
	s.registryMu.Lock()
	defer s.registryMu.Unlock()

	var doc struct {
		Retired   bool  `bson:"retired"`
		RetiredAt int64 `bson:"retired_at"`
	}

	err := s.nodes.FindOne(ctx, bson.D{{Key: "_id", Value: nodeKey}},
		options.FindOne().SetProjection(bson.D{{Key: "retired", Value: 1}, {Key: "retired_at", Value: 1}})).Decode(&doc)
	if errors.Is(err, mongo.ErrNoDocuments) {
		return false, nil
	}

	if err != nil {
		return false, fmt.Errorf("delete node %s: %w", nodeKey, err)
	}

	if !doc.Retired || doc.RetiredAt > cutoff {
		return false, nil
	}

	filter := bson.D{{Key: "node_key", Value: nodeKey}}

	for _, coll := range []*mongo.Collection{
		s.countersLast,
		s.trafficMinute,
		s.trafficHour,
		s.onlineUserMinute,
		s.onlineUserHour,
		s.onlineCurrent,
	} {
		if _, err := coll.DeleteMany(ctx, filter); err != nil {
			return false, fmt.Errorf("delete node %s from %s: %w", nodeKey, coll.Name(), err)
		}
	}

	// Row delete re-checks retired: re-list between guard and delete keeps row.
	res, err := s.nodes.DeleteOne(ctx, bson.D{{Key: "_id", Value: nodeKey}, {Key: "retired", Value: true}})
	if err != nil {
		return false, fmt.Errorf("delete node %s: %w", nodeKey, err)
	}

	return res.DeletedCount > 0, nil
}

// DeleteNode removes retired node row and all its data regardless of stamp,
// for direct purge calls. Active or unknown key is no-op.
func (s *Store) DeleteNode(ctx context.Context, nodeKey string) (bool, error) {
	return s.deleteNode(ctx, nodeKey, math.MaxInt64)
}
