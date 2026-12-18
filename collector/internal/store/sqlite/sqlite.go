// Package sqlite is the default embedded storage backend.
//
// Traffic deltas are written at ingest into BOTH minute and hour buckets
// (bytes += delta upserts), so there is no rollup job - retention is a
// DELETE per table and queries pick the resolution that fits the range.
package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/wlix13/orrery/collector/internal/store"
	"github.com/wlix13/orrery/collector/internal/xray"
)

type Store struct {
	db        *sql.DB
	writeGate chan struct{}
}

var _ store.Store = (*Store)(nil)

func Open(path string) (*Store, error) {
	dsn := "file:" + path + "?" + url.Values{
		"_pragma": []string{"busy_timeout(5000)", "journal_mode(WAL)", "synchronous(NORMAL)"},
		"_txlock": []string{"immediate"},
	}.Encode()

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}

	db.SetMaxOpenConns(8)

	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}

	return &Store{db: db, writeGate: make(chan struct{}, 1)}, nil
}

// migrations is schema history, one step per version, applied by Open past user_version. Append only, never edit shipped steps.
var migrations = []string{
	schema,
	"ALTER TABLE nodes ADD COLUMN retired INTEGER NOT NULL DEFAULT 0",
	"ALTER TABLE nodes ADD COLUMN retired_at INTEGER NOT NULL DEFAULT 0",
	// Backfill legacy retired rows with upgrade time so they get full grace window, not deletion on first sweep.
	"UPDATE nodes SET retired_at = strftime('%s','now') WHERE retired = 1 AND retired_at = 0",
}

func migrate(db *sql.DB) error {
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return fmt.Errorf("read schema version: %w", err)
	}

	if version < 0 || version > len(migrations) {
		return fmt.Errorf("unsupported schema version %d (this build knows up to %d)", version, len(migrations))
	}

	for i, step := range migrations[version:] {
		next := version + i + 1
		if err := applyMigration(db, step, next); err != nil {
			return fmt.Errorf("apply schema migration %d: %w", next, err)
		}
	}

	return nil
}

// applyMigration runs one step and stamps its version in one transaction.
func applyMigration(db *sql.DB, step string, version int) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(step); err != nil {
		return err
	}

	if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", version)); err != nil {
		return err
	}

	return tx.Commit()
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) acquireWrite(ctx context.Context) error {
	select {
	case s.writeGate <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Store) releaseWrite() { <-s.writeGate }

const schema = `
CREATE TABLE IF NOT EXISTS nodes (
  node_key      TEXT PRIMARY KEY,
  fleet         TEXT NOT NULL,
  id            TEXT NOT NULL,
  region        TEXT NOT NULL DEFAULT '',
  type          TEXT NOT NULL,
  hostname      TEXT NOT NULL DEFAULT '',
  collect       TEXT NOT NULL,
  last_ok       INTEGER NOT NULL DEFAULT 0,
  last_err      TEXT NOT NULL DEFAULT '',
  last_err_ts   INTEGER NOT NULL DEFAULT 0,
  uptime_s      INTEGER NOT NULL DEFAULT 0,
  num_goroutine INTEGER NOT NULL DEFAULT 0,
  alloc_bytes   INTEGER NOT NULL DEFAULT 0,
  sys_bytes     INTEGER NOT NULL DEFAULT 0,
  num_gc        INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS counters_last (
  node_key TEXT NOT NULL,
  name     TEXT NOT NULL,
  value    INTEGER NOT NULL,
  ts       INTEGER NOT NULL,
  PRIMARY KEY (node_key, name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS traffic_minute (
  bucket   INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  kind     TEXT NOT NULL,
  entity   TEXT NOT NULL,
  dir      TEXT NOT NULL,
  bytes    INTEGER NOT NULL,
  PRIMARY KEY (bucket, node_key, kind, entity, dir)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_tm_kind_entity ON traffic_minute (kind, entity, bucket);
CREATE TABLE IF NOT EXISTS traffic_hour (
  bucket   INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  kind     TEXT NOT NULL,
  entity   TEXT NOT NULL,
  dir      TEXT NOT NULL,
  bytes    INTEGER NOT NULL,
  PRIMARY KEY (bucket, node_key, kind, entity, dir)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_th_kind_entity ON traffic_hour (kind, entity, bucket);
CREATE TABLE IF NOT EXISTS online_user_minute (
  bucket   INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  email    TEXT NOT NULL,
  PRIMARY KEY (bucket, node_key, email)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS online_user_hour (
  bucket   INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  email    TEXT NOT NULL,
  PRIMARY KEY (bucket, node_key, email)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS online_current (
  node_key  TEXT NOT NULL,
  email     TEXT NOT NULL,
  ip        TEXT NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (node_key, email, ip)
) WITHOUT ROWID;
`

// RegisterNodes reconciles the nodes table with the configured set.
func (s *Store) RegisterNodes(ctx context.Context, nodes []Node) error {
	if err := s.acquireWrite(ctx); err != nil {
		return err
	}

	defer s.releaseWrite()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	keys := make([]string, 0, len(nodes))
	for _, n := range nodes {
		keys = append(keys, n.Key)

		if _, err := tx.ExecContext(ctx, `
			INSERT INTO nodes (node_key, fleet, id, region, type, hostname, collect, retired, retired_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)
			ON CONFLICT(node_key) DO UPDATE SET
			  fleet=excluded.fleet, id=excluded.id, region=excluded.region,
			  type=excluded.type, hostname=excluded.hostname, collect=excluded.collect,
			  retired=0, retired_at=0`,
			n.Key, n.Fleet, n.ID, n.Region, n.Type, n.Hostname, n.Collect); err != nil {
			return err
		}
	}

	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(keys)), ",")

	args := make([]any, len(keys))
	for i, k := range keys {
		args[i] = k
	}

	// Already-retired rows keep original stamp: window runs from first retirement, not latest reload.
	retireArgs := append([]any{time.Now().Unix()}, args...)
	if _, err := tx.ExecContext(ctx,
		"UPDATE nodes SET retired=1, retired_at=? WHERE node_key NOT IN ("+placeholders+") AND retired=0",
		retireArgs...); err != nil {
		return err
	}

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM online_current
		WHERE node_key NOT IN (SELECT node_key FROM nodes WHERE retired=0 AND collect='full')`); err != nil {
		return err
	}

	return tx.Commit()
}

// LastCounters loads the delta base for a node (used once per poller start).
func (s *Store) LastCounters(ctx context.Context, nodeKey string) (map[string]int64, error) {
	rows, err := s.db.QueryContext(ctx,
		"SELECT name, value FROM counters_last WHERE node_key = ?", nodeKey)
	if err != nil {
		return nil, err
	}

	defer rows.Close()

	out := map[string]int64{}

	for rows.Next() {
		var name string

		var value int64
		if err := rows.Scan(&name, &value); err != nil {
			return nil, err
		}

		out[name] = value
	}

	return out, rows.Err()
}

// WriteSample persists one poll atomically.
func (s *Store) WriteSample(ctx context.Context, smp Sample) error {
	ts := smp.TS.Unix()
	minute, hour := ts-ts%60, ts-ts%3600

	if err := s.acquireWrite(ctx); err != nil {
		return err
	}

	defer s.releaseWrite()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if err := writeCounters(ctx, tx, smp, ts); err != nil {
		return err
	}

	if err := writeTrafficBuckets(ctx, tx, smp, minute, hour); err != nil {
		return err
	}

	if err := writeNodeHealth(ctx, tx, smp, ts); err != nil {
		return err
	}

	if smp.OnlineCollected {
		if err := writeOnline(ctx, tx, smp, ts, minute, hour); err != nil {
			return err
		}
	}

	return tx.Commit()
}

func writeCounters(ctx context.Context, tx *sql.Tx, smp Sample, ts int64) error {
	upCounter, err := tx.PrepareContext(ctx, `
		INSERT INTO counters_last (node_key, name, value, ts) VALUES (?, ?, ?, ?)
		ON CONFLICT(node_key, name) DO UPDATE SET value=excluded.value, ts=excluded.ts`)
	if err != nil {
		return err
	}

	defer upCounter.Close()

	for name, value := range smp.Counters {
		if _, err := upCounter.ExecContext(ctx, smp.NodeKey, name, value, ts); err != nil {
			return err
		}
	}

	return nil
}

func writeTrafficBuckets(ctx context.Context, tx *sql.Tx, smp Sample, minute, hour int64) error {
	for table, bucket := range map[string]int64{"traffic_minute": minute, "traffic_hour": hour} {
		upTraffic, err := tx.PrepareContext(ctx, `
			INSERT INTO `+table+` (bucket, node_key, kind, entity, dir, bytes) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(bucket, node_key, kind, entity, dir) DO UPDATE SET bytes = bytes + excluded.bytes`)
		if err != nil {
			return err
		}

		for _, d := range smp.Deltas {
			if d.Bytes == 0 {
				continue
			}

			if _, err := upTraffic.ExecContext(ctx, bucket, smp.NodeKey, d.Kind, d.Entity, d.Dir, d.Bytes); err != nil {
				upTraffic.Close()
				return err
			}
		}

		upTraffic.Close()
	}

	return nil
}

func writeNodeHealth(ctx context.Context, tx *sql.Tx, smp Sample, ts int64) error {
	if smp.Sys == nil {
		_, err := tx.ExecContext(ctx,
			"UPDATE nodes SET last_ok=?, last_err='' WHERE node_key=?", ts, smp.NodeKey)

		return err
	}

	_, err := tx.ExecContext(ctx, `
		UPDATE nodes SET last_ok=?, last_err='', uptime_s=?, num_goroutine=?, alloc_bytes=?, sys_bytes=?, num_gc=?
		WHERE node_key=?`,
		ts, smp.Sys.UptimeS, smp.Sys.NumGoroutine, smp.Sys.Alloc, smp.Sys.Sys, smp.Sys.NumGC, smp.NodeKey)

	return err
}

func writeOnline(ctx context.Context, tx *sql.Tx, smp Sample, ts, minute, hour int64) error {
	if _, err := tx.ExecContext(ctx, "DELETE FROM online_current WHERE node_key=?", smp.NodeKey); err != nil {
		return err
	}

	for _, u := range smp.Online {
		if err := writeOnlineUser(ctx, tx, smp.NodeKey, u, ts); err != nil {
			return err
		}
	}

	return writeOnlinePresence(ctx, tx, smp, minute, hour)
}

// writeOnlinePresence records one row per (bucket, node, email) so queries can
// count distinct users across nodes instead of summing per-node gauges.
func writeOnlinePresence(ctx context.Context, tx *sql.Tx, smp Sample, minute, hour int64) error {
	for table, bucket := range map[string]int64{"online_user_minute": minute, "online_user_hour": hour} {
		stmt, err := tx.PrepareContext(ctx, `
			INSERT INTO `+table+` (bucket, node_key, email) VALUES (?, ?, ?)
			ON CONFLICT DO NOTHING`)
		if err != nil {
			return err
		}

		for _, u := range smp.Online {
			if _, err := stmt.ExecContext(ctx, bucket, smp.NodeKey, u.Email); err != nil {
				stmt.Close()
				return err
			}
		}

		stmt.Close()
	}

	return nil
}

func writeOnlineUser(ctx context.Context, tx *sql.Tx, nodeKey string, u xray.OnlineUser, ts int64) error {
	if len(u.IPs) == 0 {
		// Older Xray without IP-list RPCs: keep presence with a sentinel row.
		_, err := tx.ExecContext(ctx, `
			INSERT INTO online_current (node_key, email, ip, last_seen) VALUES (?, ?, '', ?)
			ON CONFLICT DO NOTHING`, nodeKey, u.Email, ts)

		return err
	}

	for _, ip := range u.IPs {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO online_current (node_key, email, ip, last_seen) VALUES (?, ?, ?, ?)
			ON CONFLICT(node_key, email, ip) DO UPDATE SET last_seen=excluded.last_seen`,
			nodeKey, u.Email, ip.IP, ip.LastSeen); err != nil {
			return err
		}
	}

	return nil
}

// MarkNodeError records a failed poll without touching traffic data.
func (s *Store) MarkNodeError(ctx context.Context, nodeKey, msg string, ts time.Time) error {
	if len(msg) > 500 {
		msg = msg[:500]
	}

	if err := s.acquireWrite(ctx); err != nil {
		return err
	}

	defer s.releaseWrite()

	_, err := s.db.ExecContext(ctx,
		"UPDATE nodes SET last_err=?, last_err_ts=? WHERE node_key=?", msg, ts.Unix(), nodeKey)

	return err
}

// Bucket span deleted per statement, so one sweep of large backlog is many
// short locks instead of single long one.
const (
	sweepSpanMinute = 3600  // an hour of minute buckets
	sweepSpanHour   = 86400 // a day of hour buckets
)

// Retention deletes buckets older than configured windows and nodes retired past retired window, with all their data.
func (s *Store) Retention(ctx context.Context, minute, hour, retiredWindow time.Duration) error {
	now := time.Now().Unix()
	for _, t := range []struct {
		table  string
		cutoff int64
		span   int64
	}{
		{"traffic_minute", now - int64(minute.Seconds()), sweepSpanMinute},
		{"online_user_minute", now - int64(minute.Seconds()), sweepSpanMinute},
		{"traffic_hour", now - int64(hour.Seconds()), sweepSpanHour},
		{"online_user_hour", now - int64(hour.Seconds()), sweepSpanHour},
	} {
		for done := false; !done; {
			var err error
			if done, err = s.sweepChunk(ctx, t.table, t.cutoff, t.span); err != nil {
				return fmt.Errorf("retention %s: %w", t.table, err)
			}
		}
	}

	// Self-heal retirement stamps: rows retired without one get grace from
	// now instead of skip forever, mirroring mongo sweep.
	if err := s.acquireWrite(ctx); err != nil {
		return err
	}

	_, err := s.db.ExecContext(ctx, "UPDATE nodes SET retired_at=? WHERE retired=1 AND retired_at=0", now)
	s.releaseWrite()

	if err != nil {
		return fmt.Errorf("retention nodes: %w", err)
	}

	// Node cleanup: retired past window. retired_at>0 guard skips rows self-heal missed until next sweep.
	cutoff := now - int64(retiredWindow.Seconds())

	rows, err := s.db.QueryContext(ctx,
		"SELECT node_key FROM nodes WHERE retired=1 AND retired_at>0 AND retired_at<=?", cutoff)
	if err != nil {
		return fmt.Errorf("retention nodes: %w", err)
	}

	var keys []string

	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			rows.Close()
			return fmt.Errorf("retention nodes: %w", err)
		}

		keys = append(keys, k)
	}

	rows.Close()

	if err := rows.Err(); err != nil {
		return fmt.Errorf("retention nodes: %w", err)
	}

	for _, k := range keys {
		if _, err := s.deleteNode(ctx, k, cutoff); err != nil {
			return fmt.Errorf("retention node %s: %w", k, err)
		}
	}

	return nil
}

// nodeDataTables lists every table holding per-node data, for DeleteNode.
var nodeDataTables = []string{
	"counters_last",
	"traffic_minute",
	"traffic_hour",
	"online_user_minute",
	"online_user_hour",
	"online_current",
}

// deleteNode removes retired node row and all its data when retirement stamp
// sits at or before cutoff. Active, unknown or post-cutoff key is no-op:
// guard runs inside same transaction as deletes.
func (s *Store) deleteNode(ctx context.Context, nodeKey string, cutoff int64) (bool, error) {
	if err := s.acquireWrite(ctx); err != nil {
		return false, err
	}

	defer s.releaseWrite()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, fmt.Errorf("delete node %s: begin tx: %w", nodeKey, err)
	}

	defer tx.Rollback()

	// Guard inside same transaction as deletes: node re-listed or re-retired
	// since sweep selection keeps row and history, unknown key is no-op.
	var (
		retired   int
		retiredAt int64
	)

	err = tx.QueryRowContext(ctx, "SELECT retired, retired_at FROM nodes WHERE node_key=?", nodeKey).Scan(&retired, &retiredAt)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}

	if err != nil {
		return false, fmt.Errorf("delete node %s: %w", nodeKey, err)
	}

	if retired == 0 || retiredAt > cutoff {
		return false, nil
	}

	for _, table := range nodeDataTables {
		if _, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE node_key=?", nodeKey); err != nil {
			return false, fmt.Errorf("delete node %s from %s: %w", nodeKey, table, err)
		}
	}

	if _, err := tx.ExecContext(ctx, "DELETE FROM nodes WHERE node_key=?", nodeKey); err != nil {
		return false, fmt.Errorf("delete node %s: %w", nodeKey, err)
	}

	if err := tx.Commit(); err != nil {
		return false, fmt.Errorf("delete node %s: commit: %w", nodeKey, err)
	}

	return true, nil
}

// DeleteNode removes retired node row and all its data regardless of stamp,
// for direct purge calls. Active or unknown key is no-op.
func (s *Store) DeleteNode(ctx context.Context, nodeKey string) (bool, error) {
	return s.deleteNode(ctx, nodeKey, math.MaxInt64)
}

// sweepChunk deletes up to span seconds of the oldest expired buckets and
// reports whether the table is now clear.
func (s *Store) sweepChunk(ctx context.Context, table string, cutoff, span int64) (bool, error) {
	if err := s.acquireWrite(ctx); err != nil {
		return false, err
	}

	defer s.releaseWrite()

	var oldest sql.NullInt64
	if err := s.db.QueryRowContext(ctx,
		"SELECT MIN(bucket) FROM "+table+" WHERE bucket < ?", cutoff).Scan(&oldest); err != nil {
		return false, err
	}

	if !oldest.Valid {
		return true, nil
	}

	// Strictly above oldest, so every pass deletes something and MIN advances.
	upper := min(oldest.Int64+span, cutoff)
	if _, err := s.db.ExecContext(ctx, "DELETE FROM "+table+" WHERE bucket < ?", upper); err != nil {
		return false, err
	}

	return upper >= cutoff, nil
}
