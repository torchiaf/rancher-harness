import type { AttachmentInput } from './api.ts';

export interface AttachmentDraft extends AttachmentInput {
  size: number;
}

const MAX_FILES = 10;
const MAX_BYTES = 5 * 1024 * 1024;

export function formatSize(n: number): string {
  return n >= 1024 * 1024 ? `${ (n / 1024 / 1024).toFixed(1) } MB` : n >= 1024 ? `${ Math.round(n / 1024) } KB` : `${ n } B`;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');

      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`failed to read ${ file.name }`));
    reader.readAsDataURL(file);
  });
}

/** Browsers name every pasted screenshot "image.png": give each a distinct name. */
function named(file: File, index: number, count: number): File {
  if (file.name && !/^image\.\w+$/i.test(file.name)) {
    return file;
  }
  const now = new Date();
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('');
  const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'bin';

  return new File([file], `pasted-${ stamp }${ count > 1 ? `-${ index + 1 }` : '' }.${ ext }`, { type: file.type });
}

/** The files of a Ctrl+V (e.g. a screenshot); pasted text is left to the field. */
export function pastedFiles(e: ClipboardEvent): File[] {
  const files = Array.from(e.clipboardData?.files || []);

  if (files.length) {
    e.preventDefault();
  }

  return files.map((f, i) => named(f, i, files.length));
}

/** `current` with the picked files added, and why some were left out. */
export async function withFiles(current: AttachmentDraft[], picked: File[]): Promise<{ files: AttachmentDraft[]; error: string }> {
  const files = [...current];
  let error = '';

  for (const file of picked) {
    if (files.length >= MAX_FILES) {
      error = `At most ${ MAX_FILES } files may be attached.`;
      break;
    }
    if (file.size > MAX_BYTES) {
      error = `"${ file.name }" exceeds the 5 MB limit.`;
      continue;
    }
    try {
      files.push({
        name:    file.name,
        type:    file.type || undefined,
        content: await readBase64(file),
        size:    file.size
      });
    } catch (err) {
      error = (err as Error).message;
    }
  }

  return {
    files,
    error
  };
}

/** Without what only the form needs. */
export function toInput(files: AttachmentDraft[]): AttachmentInput[] | undefined {
  return files.length ? files.map(({ name, type, content }) => ({
    name,
    type,
    content
  })) : undefined;
}
