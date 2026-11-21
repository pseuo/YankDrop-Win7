package desktop

import (
	"strings"
	"testing"
)

func TestValidateMountPointPlatformRules(t *testing.T) {
	tests := []struct {
		name  string
		goos  string
		point string
		want  bool
	}{
		{name: "windows drive", goos: "windows", point: "Z:", want: true},
		{name: "windows rejects directory", goos: "windows", point: `C:\mnt\share`},
		{name: "linux absolute directory", goos: "linux", point: "/mnt/share", want: true},
		{name: "darwin absolute directory", goos: "darwin", point: "/Volumes/share", want: true},
		{name: "posix rejects relative", goos: "linux", point: "share"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := validateMountPoint(tt.goos, tt.point)
			if (err == nil) != tt.want {
				t.Fatalf("validateMountPoint(%q, %q) error = %v", tt.goos, tt.point, err)
			}
		})
	}
}

func TestSanitizeMountOutputRedactsCredentials(t *testing.T) {
	got := sanitizeMountOutput([]byte("mount failed for user alice with password swordfish"), MountConfigDTO{
		Username: "alice", Password: "swordfish",
	})
	if strings.Contains(got, "alice") || strings.Contains(got, "swordfish") {
		t.Fatalf("credentials leaked in error: %q", got)
	}
}
