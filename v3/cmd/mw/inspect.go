package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"mainworks.local/v3/internal/dashboard"
	"net/http"
	"os"
	"time"
)

// This local review browser is separate from the tailnet dashboards. It
// exposes only adopted work and check metadata, never raw backup chunks.
func inspect(args []string) error {
	if len(args) != 1 || os.Getenv("MW_DATABASE_URL") == "" {
		return errors.New("mw inspect DIGEST requires the private archive database")
	}
	ctx := context.Background()
	db, err := pgxpool.New(ctx, os.Getenv("MW_DATABASE_URL"))
	if err != nil {
		return err
	}
	defer db.Close()
	var ok bool
	if err = db.QueryRow(ctx, "select exists(select from mw_archive.adoptions where digest=$1)", args[0]).Scan(&ok); err != nil {
		return err
	}
	if !ok {
		return errors.New("no adopted snapshot")
	}

	mux := http.NewServeMux()
	features, err := dashboard.ProjectFeatures(os.Getenv("MW_FEATURE_MAP"))
	if err != nil {
		return err
	}
	mux.HandleFunc("GET /", dashboard.Archive(features))
	mux.HandleFunc("GET /api/archive", func(w http.ResponseWriter, r *http.Request) {
		var data []byte
		err := db.QueryRow(r.Context(), `SELECT json_build_object('digest',a.digest,
 'work',coalesce((select json_agg(body order by id) from mw3_work where project='archive:'||a.digest),'[]'::json),
 'checks',s.inventory->'checks') FROM mw_archive.adoptions a JOIN mw_archive.snapshots s USING(digest) WHERE a.digest=$1`, args[0]).Scan(&data)
		if err != nil {
			http.Error(w, "archive unavailable", 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(data)
	})
	return servePrivate("127.0.0.1:18751", mux)
}
func servePrivate(address string, mux http.Handler) error {
	secret := rand.Text()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Frame-Options", "DENY")
		user, pass, ok := r.BasicAuth()
		if !ok || user != "operator" || subtle.ConstantTimeCompare([]byte(pass), []byte(secret)) != 1 {
			w.Header().Set("WWW-Authenticate", `Basic realm="Mainworks private console"`)
			http.Error(w, "authentication required", 401)
			return
		}
		mux.ServeHTTP(w, r)
	})
	server := http.Server{Addr: address, Handler: http.NewCrossOriginProtection().Handler(handler), ReadHeaderTimeout: 5 * time.Second}
	fmt.Fprintf(os.Stderr, "http://%s/ user operator temporary password %s\n", server.Addr, secret)
	return server.ListenAndServe()
}
