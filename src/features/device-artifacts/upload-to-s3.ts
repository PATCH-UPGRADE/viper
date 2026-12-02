/**
 * PUT one file to its presigned URL from the browser. XMLHttpRequest, because
 * fetch reports no upload progress. The URL signs the content length, which
 * the browser sets from the file itself. The content type is not signed, so
 * the header only decides what storage records for the object.
 */
export function uploadFileToS3(
  file: File,
  uploadUrl: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve();
      } else {
        reject(new Error(`Storage answered ${xhr.status}`));
      }
    };
    xhr.onerror = () =>
      reject(
        new Error(
          "The upload did not reach storage. The bucket may not allow uploads from this site.",
        ),
      );
    xhr.send(file);
  });
}
