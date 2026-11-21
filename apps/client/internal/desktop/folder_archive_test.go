package desktop

import (
	"archive/zip"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCreateFolderArchive(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "project")
	if err := os.MkdirAll(filepath.Join(source, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "README.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "nested", "data.bin"), []byte{0, 1, 2, 3}, 0o600); err != nil {
		t.Fatal(err)
	}

	archive, err := createFolderArchive(source)
	if err != nil {
		t.Fatal(err)
	}
	if archive.Name != "project.zip" || archive.Size == 0 {
		t.Fatalf("unexpected archive DTO: %+v", archive)
	}
	zr, err := zip.OpenReader(archive.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	got := map[string]string{}
	for _, file := range zr.File {
		r, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, copyErr := io.ReadAll(r)
		closeErr := r.Close()
		if copyErr != nil {
			t.Fatal(copyErr)
		}
		if closeErr != nil {
			t.Fatal(closeErr)
		}
		got[file.Name] = string(content)
	}
	if got["README.txt"] != "hello" || got["nested/data.bin"] != string([]byte{0, 1, 2, 3}) || len(got) != 2 {
		t.Fatalf("unexpected archive entries: %#v", got)
	}

	second, err := createFolderArchive(source)
	if err != nil {
		t.Fatal(err)
	}
	if second.Name != "project (1).zip" {
		t.Fatalf("same-name archive was not preserved: %+v", second)
	}
}

func TestCreateFolderArchiveRejectsEmptyAndSymlinks(t *testing.T) {
	root := t.TempDir()
	empty := filepath.Join(root, "empty")
	if err := os.Mkdir(empty, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := createFolderArchive(empty); err == nil {
		t.Fatal("expected empty directory to be rejected")
	}

	if runtime.GOOS == "windows" {
		t.Skip("creating symbolic links may require elevated privileges on Windows")
	}
	source := filepath.Join(root, "linked")
	if err := os.Mkdir(source, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(source, "link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := createFolderArchive(source); err == nil {
		t.Fatal("expected symbolic link to be rejected")
	}
}
