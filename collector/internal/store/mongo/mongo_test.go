package mongo_test

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	driver "go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/wlix13/orrery/collector/internal/store"
	mongostore "github.com/wlix13/orrery/collector/internal/store/mongo"
	"github.com/wlix13/orrery/collector/internal/store/storetest"
	"github.com/wlix13/orrery/collector/internal/xray"
)

func TestConformance(t *testing.T) {
	storetest.Run(t, openTestStore)
}

// testServerBase is a bare "mongodb://host:port" server URI (no database
// path). testSkipReason is set instead when no server is available, and
// every test skips with it. Both are set once by TestMain, before any test
// runs, so every subtest (and every top-level test in this package) shares
// the same server.
var (
	testServerBase string
	testSkipReason string
	dbCounter      int64
)

// TestMain owns the test MongoDB server's lifecycle: it must outlive every
// subtest, which a container started (and torn down) via a single
// subtest's t.Cleanup would not - the cleanup would fire as soon as that
// one subtest finished, killing the server for the rest of the suite.
func TestMain(m *testing.M) {
	os.Exit(runTests(m))
}

func runTests(m *testing.M) int {
	if uri := os.Getenv("ORRERY_TEST_MONGO_URI"); uri != "" {
		testServerBase = strings.TrimRight(uri, "/")
		return m.Run()
	}

	stop, addr, err := startMongoContainer()
	if err != nil {
		testSkipReason = err.Error()
		return m.Run()
	}

	defer stop()

	if err := waitForMongo(addr); err != nil {
		testSkipReason = fmt.Sprintf("mongo did not become ready: %v", err)
		return m.Run()
	}

	testServerBase = addr

	return m.Run()
}

// openTestStore is the storetest.Factory: every call gets a fresh, empty
// database on the shared test server.
func openTestStore(t *testing.T) store.Store {
	t.Helper()

	if testServerBase == "" {
		t.Skip(testSkipReason)
	}

	n := atomic.AddInt64(&dbCounter, 1)
	uri := fmt.Sprintf("%s/orrery_test_%d", testServerBase, n)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	s, err := mongostore.Open(ctx, uri)
	if err != nil {
		t.Fatalf("open mongo store: %v", err)
	}

	t.Cleanup(func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer dropCancel()

		if err := s.DropDatabase(dropCtx); err != nil {
			t.Errorf("drop test database: %v", err)
		}

		if err := s.Close(); err != nil {
			t.Errorf("close mongo store: %v", err)
		}
	})

	return s
}

// startMongoContainer launches a throwaway mongo:8 container bound to a
// random host port and returns a func that stops it, plus its server URI.
func startMongoContainer() (stop func(), addr string, err error) {
	if _, err := exec.LookPath("docker"); err != nil {
		return nil, "", fmt.Errorf("docker not found in PATH: %w", err)
	}

	// Omitting the host port (rather than pinning ":0:") asks the daemon
	// for a random free port; it's the portable spelling across Docker and
	// Podman's docker-CLI shim, both of which this backend may run under.
	out, err := exec.Command("docker", "run", "-d", "--rm", "-p", "127.0.0.1::27017", "mongo:8").CombinedOutput()
	if err != nil {
		return nil, "", fmt.Errorf("docker run mongo:8: %w: %s", err, out)
	}

	cid := strings.TrimSpace(string(out))
	stop = func() { _ = exec.Command("docker", "stop", cid).Run() }

	portOut, err := exec.Command("docker", "port", cid, "27017/tcp").Output()
	if err != nil {
		stop()
		return nil, "", fmt.Errorf("docker port: %w", err)
	}

	hostPort := strings.TrimSpace(strings.SplitN(string(portOut), "\n", 2)[0])
	if hostPort == "" {
		stop()
		return nil, "", fmt.Errorf("docker port returned no mapping")
	}

	return stop, "mongodb://" + hostPort, nil
}

// waitForMongo retries a bare connect+ping until the server accepts
// connections or the deadline passes.
func waitForMongo(uri string) error {
	deadline := time.Now().Add(30 * time.Second)

	var lastErr error

	for time.Now().Before(deadline) {
		err := pingOnce(uri)
		if err == nil {
			return nil
		}

		lastErr = err

		time.Sleep(500 * time.Millisecond)
	}

	return fmt.Errorf("mongo not ready after 30s: %w", lastErr)
}

func pingOnce(uri string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	client, err := driver.Connect(options.Client().ApplyURI(uri))
	if err != nil {
		return err
	}

	defer func() { _ = client.Disconnect(context.Background()) }()

	return client.Ping(ctx, nil)
}

// TestMigrationsRunOnce checks migration runner: first Open applies and records pending migrations, later Opens skip recorded ones.
func TestMigrationsRunOnce(t *testing.T) {
	if testServerBase == "" {
		t.Skip(testSkipReason)
	}

	ctx := context.Background()
	name := fmt.Sprintf("orrery_test_migrations_%d", atomic.AddInt64(&dbCounter, 1))
	uri := testServerBase + "/" + name

	raw, err := driver.Connect(options.Client().ApplyURI(uri))
	if err != nil {
		t.Fatal(err)
	}

	db := raw.Database(name)
	nodes := db.Collection("nodes")
	records := db.Collection("schema_migrations")

	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		if err := db.Drop(dropCtx); err != nil {
			t.Errorf("drop test database: %v", err)
		}

		if err := raw.Disconnect(context.Background()); err != nil {
			t.Errorf("disconnect raw client: %v", err)
		}
	})

	// Legacy retired node, as pre-migration builds wrote it: no retired_at.
	if _, err := nodes.InsertOne(ctx, bson.D{
		{Key: "_id", Value: "main/old01"},
		{Key: "fleet", Value: "main"},
		{Key: "retired", Value: true},
	}); err != nil {
		t.Fatal(err)
	}

	open := func() *mongostore.Store {
		t.Helper()

		s, err := mongostore.Open(ctx, uri)
		if err != nil {
			t.Fatalf("open store: %v", err)
		}

		t.Cleanup(func() { _ = s.Close() })

		return s
	}

	retiredAt := func() *int64 {
		t.Helper()

		var doc struct {
			RetiredAt *int64 `bson:"retired_at"`
		}

		if err := nodes.FindOne(ctx, bson.D{{Key: "_id", Value: "main/old01"}}).Decode(&doc); err != nil {
			t.Fatal(err)
		}

		return doc.RetiredAt
	}

	recordCount := func() int64 {
		t.Helper()

		n, err := records.CountDocuments(ctx, bson.D{{Key: "_id", Value: "retired_at_backfill"}})
		if err != nil {
			t.Fatal(err)
		}

		return n
	}

	s := open()

	if got := retiredAt(); got == nil || *got <= 0 {
		t.Fatalf("retired_at after first Open = %v, want stamped", got)
	}

	if n := recordCount(); n != 1 {
		t.Fatalf("migration records = %d, want 1", n)
	}

	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// Tamper: drop stamp, re-run would restore it.
	if _, err := nodes.UpdateOne(ctx,
		bson.D{{Key: "_id", Value: "main/old01"}},
		bson.D{{Key: "$unset", Value: bson.D{{Key: "retired_at", Value: ""}}}}); err != nil {
		t.Fatal(err)
	}

	s2 := open()

	defer func() {
		if err := s2.Close(); err != nil {
			t.Errorf("close store: %v", err)
		}
	}()

	if got := retiredAt(); got != nil {
		t.Fatalf("retired_at after reopen = %v, want absent (migration must not re-run)", *got)
	}

	if n := recordCount(); n != 1 {
		t.Fatalf("migration records after reopen = %d, want 1", n)
	}
}

// TestRetentionSelfHealsStamp checks sweep stamps retired rows missing
// retired_at (rollback binary writes) instead of skipping them forever.
func TestRetentionSelfHealsStamp(t *testing.T) {
	if testServerBase == "" {
		t.Skip(testSkipReason)
	}

	ctx := context.Background()
	name := fmt.Sprintf("orrery_test_selfheal_%d", atomic.AddInt64(&dbCounter, 1))
	uri := testServerBase + "/" + name

	raw, err := driver.Connect(options.Client().ApplyURI(uri))
	if err != nil {
		t.Fatal(err)
	}

	db := raw.Database(name)
	nodes := db.Collection("nodes")

	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		if err := db.Drop(dropCtx); err != nil {
			t.Errorf("drop test database: %v", err)
		}

		if err := raw.Disconnect(context.Background()); err != nil {
			t.Errorf("disconnect raw client: %v", err)
		}
	})

	s, err := mongostore.Open(ctx, uri)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}

	defer func() {
		if err := s.Close(); err != nil {
			t.Errorf("close store: %v", err)
		}
	}()

	// Retired row without stamp, written after Open so recorded backfill
	// cannot reach it: simulates rollback binary write.
	if _, err := nodes.InsertOne(ctx, bson.D{
		{Key: "_id", Value: "main/old01"},
		{Key: "fleet", Value: "main"},
		{Key: "retired", Value: true},
	}); err != nil {
		t.Fatal(err)
	}

	// Long window: row kept, self-heal still stamps it.
	if err := s.Retention(ctx, 72*time.Hour, 90*24*time.Hour, 100*24*time.Hour); err != nil {
		t.Fatal(err)
	}

	var doc struct {
		RetiredAt *int64 `bson:"retired_at"`
	}

	if err := nodes.FindOne(ctx, bson.D{{Key: "_id", Value: "main/old01"}}).Decode(&doc); err != nil {
		t.Fatal(err)
	}

	if doc.RetiredAt == nil || *doc.RetiredAt <= 0 {
		t.Fatalf("retired_at not self-healed: %+v", doc.RetiredAt)
	}
}

// TestDeleteNodeLeavesNoOrphans checks collections directly: join-filtered
// reads cannot see orphan records after node row deletion.
func TestDeleteNodeLeavesNoOrphans(t *testing.T) {
	if testServerBase == "" {
		t.Skip(testSkipReason)
	}

	ctx := context.Background()
	name := fmt.Sprintf("orrery_test_orphans_%d", atomic.AddInt64(&dbCounter, 1))
	uri := testServerBase + "/" + name

	raw, err := driver.Connect(options.Client().ApplyURI(uri))
	if err != nil {
		t.Fatal(err)
	}

	db := raw.Database(name)

	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		if err := db.Drop(dropCtx); err != nil {
			t.Errorf("drop test database: %v", err)
		}

		if err := raw.Disconnect(context.Background()); err != nil {
			t.Errorf("disconnect raw client: %v", err)
		}
	})

	s, err := mongostore.Open(ctx, uri)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}

	defer func() {
		if err := s.Close(); err != nil {
			t.Errorf("close store: %v", err)
		}
	}()

	nodes := []store.Node{
		{Key: "main/mskA00", Fleet: "main", ID: "mskA00", Type: "hub", Collect: "full"},
		{Key: "main/nlA00", Fleet: "main", ID: "nlA00", Type: "exit", Collect: "traffic"},
	}

	if err := s.RegisterNodes(ctx, nodes); err != nil {
		t.Fatal(err)
	}

	if err := s.WriteSample(ctx, store.Sample{
		NodeKey: "main/nlA00", TS: time.Now(),
		Counters:        map[string]int64{"c": 1},
		Deltas:          []store.Delta{{Kind: "inbound", Entity: "t", Dir: "up", Bytes: 1}},
		Online:          []xray.OnlineUser{{Email: "u@ns", IPs: []xray.OnlineIP{{IP: "192.0.2.1", LastSeen: time.Now().Unix()}}}},
		OnlineCollected: true,
	}); err != nil {
		t.Fatal(err)
	}

	// Retire exit, then purge it.
	if err := s.RegisterNodes(ctx, nodes[:1]); err != nil {
		t.Fatal(err)
	}

	// Reseed online_current after retirement: RegisterNodes prunes rows of
	// non-full nodes, so orphan check below passes vacuously without this.
	if err := s.WriteSample(ctx, store.Sample{
		NodeKey: "main/nlA00", TS: time.Now(),
		Online:          []xray.OnlineUser{{Email: "u@ns", IPs: []xray.OnlineIP{{IP: "192.0.2.1", LastSeen: time.Now().Unix()}}}},
		OnlineCollected: true,
	}); err != nil {
		t.Fatal(err)
	}

	pre, err := db.Collection("online_current").CountDocuments(ctx, bson.D{{Key: "node_key", Value: "main/nlA00"}})
	if err != nil {
		t.Fatal(err)
	}

	if pre == 0 {
		t.Fatal("no online_current records before delete: orphan check would be vacuous")
	}

	deleted, err := s.DeleteNode(ctx, "main/nlA00")
	if err != nil {
		t.Fatal(err)
	}

	if !deleted {
		t.Fatal("retired node not deleted")
	}

	colls := []string{"nodes", "counters_last", "traffic_minute", "traffic_hour", "online_user_minute", "online_user_hour", "online_current"}

	for _, coll := range colls {
		filter := bson.D{{Key: "node_key", Value: "main/nlA00"}}
		if coll == "nodes" {
			filter = bson.D{{Key: "_id", Value: "main/nlA00"}}
		}

		n, err := db.Collection(coll).CountDocuments(ctx, filter)
		if err != nil {
			t.Fatal(err)
		}

		if n != 0 {
			t.Errorf("collection %s still has %d records for deleted node", coll, n)
		}
	}
}
