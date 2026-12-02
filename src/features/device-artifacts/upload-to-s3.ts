/**
 * How long a PUT can go without a progress event before it counts as
 * stalled. A stall timer instead of `xhr.timeout`, which caps the whole
 * transfer and would cut a large file on a slow link.
 */
const STALL_TIMEOUT_MS = 60_000;

/**
 * PUT one file to its presigned URL from the browser. XMLHttpRequest, because
 * fetch reports no upload progress. The URL signs the content length, which
 * the browser sets from the file itself. The content type is not signed, so
 * the header only decides what storage records for the object, and so what
 * the download link opens as: a PDF with its own type opens inline.
 */
export function uploadFileToS3(
  file: File,
  uploadUrl: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let stall: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        xhr.abort();
        reject(new Error("The upload stalled: no progress for a minute."));
      }, STALL_TIMEOUT_MS);
    };
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader(
      "Content-Type",
      file.type || "application/octet-stream",
    );
    xhr.upload.onprogress = (event) => {
      armStall();
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      clearTimeout(stall);
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve();
      } else {
        reject(new Error(`Storage answered ${xhr.status}`));
      }
    };
    xhr.onerror = () => {
      clearTimeout(stall);
      reject(
        new Error(
          "The upload did not reach storage. The bucket may not allow uploads from this site.",
        ),
      );
    };
    armStall();
    xhr.send(file);
  });
}
