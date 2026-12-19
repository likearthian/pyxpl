//go:build !windows

package gateway

func (w *Desktop) InstalledFonts() []string { return []string{} }
