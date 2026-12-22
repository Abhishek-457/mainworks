package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/publish"
)

// releaseDrift compares a verified release with the published feed entry.
// With -commission it creates the single next-patch release work through
// the ordinary goal plan, unless dispatch is paused. It never writes Git or
// the feed.
func releaseDrift(ctx context.Context, s *ledger.Store, out io.Writer, args []string) error {
	flags := flag.NewFlagSet("release-drift", flag.ContinueOnError)
	commission := flags.Bool("commission", false, "plan the next patch release unless paused")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 4 {
		return errors.New("mw release-drift [-commission] VERIFIED_VERSION VERIFIED_REVISION PUBLISHED_VERSION PUBLISHED_REVISION")
	}
	a := flags.Args()
	d, err := publish.Plan(publish.Release{Version: a[0], Revision: a[1]}, publish.Release{Version: a[2], Revision: a[3]})
	if err == nil && *commission {
		d, err = publish.Commission(ctx, s, d)
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(d)
}
