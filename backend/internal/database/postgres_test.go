package database

import (
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestPostgresPresetConfig(t *testing.T) {
	profile := Connection{
		Preset: "postgres", Host: "::1", Port: 5432, Database: "sample db",
		User: "analyst", Password: "test:/?#@", SSLMode: "verify-full",
	}
	config, err := profile.config()
	if err != nil {
		t.Fatal(err)
	}
	if config.Host != profile.Host || config.Port != uint16(profile.Port) ||
		config.Database != profile.Database || config.User != profile.User ||
		config.Password != profile.Password || config.TLSConfig == nil ||
		config.DefaultQueryExecMode != pgx.QueryExecModeExec {
		t.Fatal("PostgreSQL connection settings did not round-trip")
	}
}

func TestAdobePresetRequiresTLS(t *testing.T) {
	profile := Connection{
		Preset: "adobe", Host: "query.example", Port: 80, Database: "sandbox:all",
		User: "analyst", SSLMode: "require",
	}
	config, err := profile.config()
	if err != nil {
		t.Fatal(err)
	}
	if config.TLSConfig == nil || config.Port != 80 || config.Database != profile.Database {
		t.Fatal("Adobe connection settings did not round-trip")
	}
	for _, mode := range []string{"prefer", "disable"} {
		profile.SSLMode = mode
		if _, err := profile.config(); err == nil {
			t.Errorf("Adobe preset accepted %s", mode)
		}
	}
}
