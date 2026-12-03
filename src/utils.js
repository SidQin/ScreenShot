// ── ArrayBuffer → base64（分块编码，避免大图栈溢出）──
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

// ── base64 → Blob ──
function base64ToBlob(base64, mimeType) {
  const binary = atob(base64);
  const bytes  = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

// ── Blob → dataUrl ──
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// 延时函数
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 使用 downloads API 下载图片
async function downloadImage(dataUrl, filename) {
  try {
    const downloadId = await chrome.downloads.download({
      url: dataUrl, filename, saveAs: true, conflictAction: 'uniquify'
    });
    return downloadId;
  } catch (error) {
    console.error('下载失败:', error);
    throw error;
  }
}
