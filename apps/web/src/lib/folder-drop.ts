/**
 * 目录拖拽（U5）。
 *
 * 浏览器拖文件夹进来时，`dataTransfer.files` 只是一个「空壳」File 项：
 * 它没有真实内容，要读它必须再往回问 `dataTransfer.items[i].webkitGetAsEntry()`。
 * 这是这套 API 唯一的入口，也是很多人第一次写时踩的坑——
 * 直接读 files 只会拿到 0 个可用文件，或者一个 0 字节的同名条目。
 *
 * 三条必须做对的细节：
 *
 * 1. **递归要串行**。`FileSystemDirectoryReader.readEntries()` 每次最多返回 100 条，
 *    必须循环读到返回空数组为止；并发调用同一个 reader 会丢条目。
 * 2. **路径必须自己剪**。entry 的 fullPath 由浏览器给出且以 `/` 开头，
 *    但它是客户端可控的，所以这里再剪一次 `..` 与空段，
 *    避免有人构造出 `../../etc/passwd` 形式的条目名进到 zip 里。
 * 3. **保留空目录是没有意义的**。本产品传的是文件，空目录无法在接收端重建，
 *    也不会给用户带来任何价值，直接跳过。
 */

/** 单次拖拽最多接收的条目数：与后端 MAX_ENTRIES_PER_TRANSFER 的默认量级对齐 */
const MAX_ENTRIES = 500;

/** 单个文件上限：与 send-page 里的全局兜底一致，超出的在入口就丢掉 */
const MAX_FILE_BYTES = 5 * 1024 * 1024 * 1024;

export interface CollectedFile {
  /** 真实的 File 对象，用于切片上传 */
  file: File;
  /**
   * 相对路径（不含开头的 `/`）。非目录拖拽时为空串，
   * 与 FileMeta.path 的默认值语义一致。
   */
  path: string;
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (cb: (f: File) => void, err: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      cb: (entries: FileSystemEntryLike[]) => void,
      err: (e: unknown) => void,
    ) => void;
  };
}

/**
 * 把 entry 的 fullPath 归一化成「安全的相对路径」。
 *
 * 规则与 Go 客户端保持一致：反斜杠统一、去根、删除 `.` 与 `..` 段、
 * 深度上限 16 层。**删除而不是替换**是关键——
 * 把 `..` 换成 `_` 会造出 `.._.._etc` 这种看起来很怪但确实落在预期外的名字。
 */
export function normalizeEntryPath(raw: string, maxDepth = 16): string {
  const unified = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts: string[] = [];
  for (const seg of unified.split('/')) {
    if (!seg || seg === '.' || seg === '..') continue;
    parts.push(seg);
    if (parts.length >= maxDepth) break;
  }
  return parts.join('/');
}

function readFileEntry(entry: FileSystemEntryLike): Promise<File | null> {
  return new Promise((resolve) => {
    if (!entry.file) {
      resolve(null);
      return;
    }
    entry.file(
      (f) => resolve(f),
      () => resolve(null),
    );
  });
}

/** 读完一个目录的全部直接子项（readEntries 需要循环到空数组） */
function readAllEntries(
  reader: NonNullable<ReturnType<NonNullable<FileSystemEntryLike['createReader']>>>,
): Promise<FileSystemEntryLike[]> {
  const all: FileSystemEntryLike[] = [];
  return new Promise((resolve) => {
    const step = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(all);
            return;
          }
          all.push(...batch);
          // 串行：同一个 reader 并发调用会静默丢条目
          step();
        },
        () => resolve(all),
      );
    };
    step();
  });
}

async function walk(
  entry: FileSystemEntryLike,
  out: CollectedFile[],
  depth: number,
): Promise<void> {
  if (out.length >= MAX_ENTRIES || depth > 16) return;

  if (entry.isFile) {
    const file = await readFileEntry(entry);
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return;
    out.push({ file, path: normalizeEntryPath(entry.fullPath) });
    return;
  }

  if (entry.isDirectory && entry.createReader) {
    const children = await readAllEntries(entry.createReader());
    for (const child of children) {
      if (out.length >= MAX_ENTRIES) return;
      // 串行递归：并发读同一个目录流同样会丢条目
      await walk(child, out, depth + 1);
    }
  }
}

/**
 * 从一次拖放 / 粘贴事件里收集文件。
 *
 * 返回 `{ files, truncated }`：`truncated` 表示触到了条目上限，
 * 调用方据此给用户一句「只收了前 N 个」的提示——
 * 静默截断会让人以为整批都传了，这在传项目目录时是灾难。
 */
export async function collectDroppedFiles(
  dataTransfer: DataTransfer | null,
): Promise<{ files: CollectedFile[]; truncated: boolean }> {
  if (!dataTransfer) return { files: [], truncated: false };

  const entries: FileSystemEntryLike[] = [];
  // items 与 files 是两份视图，items 才带 entry
  for (let i = 0; i < dataTransfer.items.length; i += 1) {
    const item = dataTransfer.items[i];
    if (!item || item.kind !== 'file') continue;
    const entry = (
      item as DataTransferItem & {
        webkitGetAsEntry?: () => FileSystemEntryLike | null;
      }
    ).webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }

  // 没有 entry（老浏览器 / 普通文件选择）：退回扁平的 files 列表
  if (entries.length === 0) {
    const flat = Array.from(dataTransfer.files)
      .filter((f) => f.size <= MAX_FILE_BYTES)
      .slice(0, MAX_ENTRIES)
      .map((file) => ({ file, path: '' }));
    return { files: flat, truncated: dataTransfer.files.length > flat.length };
  }

  const out: CollectedFile[] = [];
  for (const entry of entries) {
    await walk(entry, out, 0);
  }
  return { files: out, truncated: out.length >= MAX_ENTRIES };
}

/** 从 File 列表推断 path：选择框 / 粘贴得到的文件没有目录信息，一律空串 */
export function filesWithoutPaths(files: File[]): CollectedFile[] {
  return files.map((file) => ({ file, path: '' }));
}
