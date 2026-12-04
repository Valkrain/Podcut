export interface OpmlFeedItem {
  title: string;
  description?: string;
  xmlUrl: string;
  htmlUrl?: string;
  category?: string;
}

export function escapeXmlAttr(value: string): string {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function normalizeDriveDirectDownloadUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  const ucMatch = trimmed.match(
    /^https?:\/\/drive\.google\.com\/uc\?(?:.*&)?id=([a-zA-Z0-9_-]+)/i
  );
  if (ucMatch?.[1]) {
    return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
      ucMatch[1]
    )}&export=download&confirm=t`;
  }
  return trimmed;
}

export function buildOpmlXml(params: {
  title?: string;
  ownerName?: string;
  feeds: OpmlFeedItem[];
}): string {
  const nowUtc = new Date().toUTCString();
  const docTitle =
    String(params.title || '').trim() || 'PodCut Studio Podcast Feeds';
  const ownerName = String(params.ownerName || '').trim();

  const outlineLines = params.feeds
    .filter((f) => f && f.xmlUrl && f.xmlUrl.trim().length > 0)
    .map((f) => {
      const normalizedXmlUrl = normalizeDriveDirectDownloadUrl(f.xmlUrl);
      const attrs: string[] = [
        'type="rss"',
        `text="${escapeXmlAttr(f.title)}"`,
        `title="${escapeXmlAttr(f.title)}"`,
        `xmlUrl="${escapeXmlAttr(normalizedXmlUrl)}"`,
      ];
      if (f.description?.trim()) {
        attrs.push(`description="${escapeXmlAttr(f.description.trim())}"`);
      }
      if (f.htmlUrl?.trim()) {
        attrs.push(`htmlUrl="${escapeXmlAttr(f.htmlUrl.trim())}"`);
      }
      if (f.category?.trim()) {
        attrs.push(`category="${escapeXmlAttr(f.category.trim())}"`);
      }
      return `    <outline ${attrs.join(' ')} />`;
    })
    .join('\n');

  const ownerLine = ownerName
    ? `    <ownerName>${escapeXmlAttr(ownerName)}</ownerName>\n`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>${escapeXmlAttr(docTitle)}</title>
    <dateCreated>${escapeXmlAttr(nowUtc)}</dateCreated>
    <dateModified>${escapeXmlAttr(nowUtc)}</dateModified>
${ownerLine}  </head>
  <body>
${outlineLines}
  </body>
</opml>
`;
}

export function triggerOpmlDownload(opmlXml: string, fileName: string): void {
  const safeName = fileName.toLowerCase().endsWith('.opml')
    ? fileName
    : `${fileName}.opml`;
  const blob = new Blob([opmlXml], {
    type: 'text/x-opml+xml;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
