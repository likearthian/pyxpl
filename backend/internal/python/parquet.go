package python

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/likearthian/pyxpl/backend/pkg/dto"
)

func PreviewParquet(preview dto.FilePreview) (dto.FilePreview, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd, _, err := pythonCommand(ctx, "", "parquet-preview", "", false, preview.Path)
	if err != nil {
		return preview, fmt.Errorf("Parquet preview requires Python with pyarrow: %w", err)
	}
	data, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return preview, errors.New("Parquet preview timed out")
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return preview, fmt.Errorf("Unable to preview Parquet: %s", strings.TrimSpace(string(exit.Stderr)))
		}
		return preview, fmt.Errorf("Unable to preview Parquet: %w", err)
	}
	if err := json.Unmarshal(data, &preview); err != nil {
		return preview, fmt.Errorf("Invalid Parquet preview: %w", err)
	}
	return preview, nil
}
