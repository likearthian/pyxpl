package main

import (
	"embed"
	"io/fs"
	"log"
	"os"

	"github.com/likearthian/pyxpl/backend/api"
)

//go:embed web
var assets embed.FS

//go:embed mygo.json
var appManifest []byte

func main() {
	var initialPath string
	if len(os.Args) > 1 {
		initialPath = os.Args[1]
	}
	web, err := fs.Sub(assets, "web")
	if err != nil {
		log.Fatal(err)
	}
	if err := api.Run(initialPath, appManifest, web); err != nil {
		log.Print(err)
	}
}
