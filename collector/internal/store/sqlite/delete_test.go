package sqlite

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/wlix13/orrery/collector/internal/store"
	"github.com/wlix13/orrery/collector/internal/xray"
)

var deleteTestNodes = []store.Node{
	{Key: "main/mskA00", Fleet: "main", ID: "mskA00", Type: "hub", Collect: "full"},
	{Key: "main/nlA00", Fleet: "main", ID: "nlA00", Type: "exit", Collect: "traffic"},
}

func seedDeleteTestNode(t *testing.T, s *Store) {
	t.Helper()

	ctx := context.Background()

	if err := s.RegisterNodes(ctx, deleteTestNodes); err != nil {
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

	// Retire exit: stamp lands at now.
	if err := s.RegisterNodes(ctx, deleteTestNodes[:1]); err != nil {
		t.Fatal(err)
	}
}

// TestDeleteNodeCutoffGuard checks deleteNode rechecks retirement stamp
// against cutoff inside same transaction as deletes.
func TestDeleteNodeCutoffGuard(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}

	defer s.Close()

	seedDeleteTestNode(t, s)

	ctx := context.Background()
	now := time.Now().Unix()

	// Cutoff before stamp: node keeps row and history.
	deleted, err := s.deleteNode(ctx, "main/nlA00", now-3600)
	if err != nil {
		t.Fatal(err)
	}

	if deleted {
		t.Fatal("post-cutoff node deleted")
	}

	last, err := s.LastCounters(ctx, "main/nlA00")
	if err != nil {
		t.Fatal(err)
	}

	if len(last) == 0 {
		t.Fatal("post-cutoff node lost history")
	}

	// Cutoff past stamp: deletion proceeds.
	deleted, err = s.deleteNode(ctx, "main/nlA00", now+3600)
	if err != nil {
		t.Fatal(err)
	}

	if !deleted {
		t.Fatal("expired node not deleted")
	}
}

// TestDeleteNodeLeavesNoOrphans checks backend tables directly: join-filtered
// reads cannot see orphan records after node row deletion.
func TestDeleteNodeLeavesNoOrphans(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}

	defer s.Close()

	seedDeleteTestNode(t, s)

	// Reseed online_current after retirement: RegisterNodes prunes rows of
	// non-full nodes, so orphan check below passes vacuously without this.
	if err := s.WriteSample(context.Background(), store.Sample{
		NodeKey: "main/nlA00", TS: time.Now(),
		Online:          []xray.OnlineUser{{Email: "u@ns", IPs: []xray.OnlineIP{{IP: "192.0.2.1", LastSeen: time.Now().Unix()}}}},
		OnlineCollected: true,
	}); err != nil {
		t.Fatal(err)
	}

	var pre int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM online_current WHERE node_key=?", "main/nlA00").Scan(&pre); err != nil {
		t.Fatal(err)
	}

	if pre == 0 {
		t.Fatal("no online_current rows before delete: orphan check would be vacuous")
	}

	deleted, err := s.DeleteNode(context.Background(), "main/nlA00")
	if err != nil {
		t.Fatal(err)
	}

	if !deleted {
		t.Fatal("retired node not deleted")
	}

	for _, table := range append([]string{"nodes"}, nodeDataTables...) {
		var n int
		if err := s.db.QueryRow("SELECT COUNT(*) FROM "+table+" WHERE node_key=?", "main/nlA00").Scan(&n); err != nil {
			t.Fatal(err)
		}

		if n != 0 {
			t.Errorf("table %s still has %d rows for deleted node", table, n)
		}
	}
}

// TestRetentionSelfHealsStamp checks sweep stamps retired rows missing
// retired_at instead of skipping them forever, mirroring mongo backend.
func TestRetentionSelfHealsStamp(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}

	defer s.Close()

	seedDeleteTestNode(t, s)

	ctx := context.Background()

	// Rollback binary write simulation: clear stamp on retired row.
	if _, err := s.db.ExecContext(ctx, "UPDATE nodes SET retired_at=0 WHERE node_key=?", "main/nlA00"); err != nil {
		t.Fatal(err)
	}

	// Long window: row kept, self-heal still stamps it.
	if err := s.Retention(ctx, 72*time.Hour, 90*24*time.Hour, 100*24*time.Hour); err != nil {
		t.Fatal(err)
	}

	var retiredAt int64
	if err := s.db.QueryRow("SELECT retired_at FROM nodes WHERE node_key=?", "main/nlA00").Scan(&retiredAt); err != nil {
		t.Fatal(err)
	}

	if retiredAt <= 0 {
		t.Fatalf("retired_at not self-healed: %d", retiredAt)
	}

	// Zero window: self-healed row now expires and is deleted.
	if err := s.Retention(ctx, 72*time.Hour, 90*24*time.Hour, 0); err != nil {
		t.Fatal(err)
	}

	var n int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM nodes WHERE node_key=?", "main/nlA00").Scan(&n); err != nil {
		t.Fatal(err)
	}

	if n != 0 {
		t.Fatal("self-healed row not deleted at zero window")
	}
}
