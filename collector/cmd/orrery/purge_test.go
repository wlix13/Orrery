package main

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/wlix13/orrery/collector/internal/config"
	"github.com/wlix13/orrery/collector/internal/store"
	"github.com/wlix13/orrery/collector/internal/store/sqlite"
)

// TestPurgeCLI pins purge command contract against real sqlite store:
// retired node purged with data gone, unknown node and active node refused.
func TestPurgeCLI(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	ctx := context.Background()

	st, err := sqlite.Open(path)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = st.Close() })

	nodes := []store.Node{
		{Key: "main/mskA00", Fleet: "main", ID: "mskA00", Type: "hub", Collect: "full"},
		{Key: "main/nlA00", Fleet: "main", ID: "nlA00", Type: "exit", Collect: "traffic"},
	}

	if err := st.RegisterNodes(ctx, nodes); err != nil {
		t.Fatal(err)
	}

	if err := st.WriteSample(ctx, store.Sample{
		NodeKey: "main/nlA00", TS: time.Now(),
		Counters: map[string]int64{"c": 1},
		Deltas:   []store.Delta{{Kind: "inbound", Entity: "t", Dir: "up", Bytes: 1}},
	}); err != nil {
		t.Fatal(err)
	}

	// Retire exit.
	if err := st.RegisterNodes(ctx, nodes[:1]); err != nil {
		t.Fatal(err)
	}

	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	cfg := &config.Config{DB: path}

	if err := purge(cfg, "main/nlA00"); err != nil {
		t.Fatalf("purge retired node: %v", err)
	}

	// Data actually gone: reopen and check registry-independent reads.
	st2, err := sqlite.Open(path)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = st2.Close() })

	last, err := st2.LastCounters(ctx, "main/nlA00")
	if err != nil {
		t.Fatal(err)
	}

	if len(last) != 0 {
		t.Errorf("purged node still has counter baseline: %+v", last)
	}

	if err := st2.Close(); err != nil {
		t.Fatal(err)
	}

	if err := purge(cfg, "main/nlA00"); err == nil {
		t.Fatal("purge unknown node succeeded")
	}

	if err := purge(cfg, "main/mskA00"); err == nil {
		t.Fatal("purge active node succeeded")
	}
}
