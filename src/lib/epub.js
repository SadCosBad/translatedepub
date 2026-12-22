// Build an EPUB 3 file (with an EPUB 2 NCX for older readers).
import { ZipWriter } from './zip.js';
import { escapeXml, uid } from './util.js';

const CSS = `
body { font-family: serif; line-height: 1.6; margin: 0 5%; }
h1, h2 { text-align: center; line-height: 1.3; margin: 1.2em 0 1em; }
h1 { font-size: 1.6em; } h2 { font-size: 1.3em; }
p { text-indent: 1.5em; margin: 0 0 0.6em; text-align: justify; }
p.orig { color: #666; font-size: 0.9em; text-indent: 0; margin-bottom: 0.2em; }
p.tr { margin-bottom: 1em; }
.meta { text-align: center; text-indent: 0; }
.desc { font-style: italic; }
.src { font-size: 0.8em; color: #777; text-align: center; text-indent: 0; word-break: break-all; }
`;

function xhtml(title, body, lang) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeXml(lang)}" xml:lang="${escapeXml(lang)}">
<head><meta charset="utf-8"/><title>${escapeXml(title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
${body}
</body>
</html>`;
}

/**
 * @param {object} book
 * @param {string} book.title
 * @param {string} [book.author]
 * @param {string} [book.description]
 * @param {string} book.lang         BCP-47 code of the book's text
 * @param {string} [book.sourceUrl]
 * @param {Array<{title:string, paragraphs:string[], original?:string[], originalTitle?:string, url?:string}>} book.chapters
 * @param {boolean} [book.bilingual] interleave original and translated paragraphs
 * @returns {Promise<Blob>}
 */
export async function buildEpub(book) {
  const id = `urn:uuid:${crypto.randomUUID ? crypto.randomUUID() : uid()}`;
  const lang = book.lang || 'und';
  const zip = new ZipWriter();
  zip.add('mimetype', 'application/epub+zip', { store: true });
  zip.add('META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);
  zip.add('OEBPS/style.css', CSS);

  // Title page
  const titleBody = [
    `<h1>${escapeXml(book.title)}</h1>`,
    book.author ? `<p class="meta">${escapeXml(book.author)}</p>` : '',
    book.originalTitle && book.originalTitle !== book.title ? `<p class="meta">${escapeXml(book.originalTitle)}</p>` : '',
    book.description ? `<p class="meta desc">${escapeXml(book.description)}</p>` : '',
    book.sourceUrl ? `<p class="src">${escapeXml(book.sourceUrl)}</p>` : '',
    book.note ? `<p class="src">${escapeXml(book.note)}</p>` : '',
  ].join('\n');
  zip.add('OEBPS/title.xhtml', xhtml(book.title, titleBody, lang));

  const files = [];
  book.chapters.forEach((ch, i) => {
    const name = `ch${String(i + 1).padStart(5, '0')}.xhtml`;
    const title = ch.title || `Chapter ${i + 1}`;
    let body = `<h2>${escapeXml(title)}</h2>\n`;
    if (book.bilingual && ch.original && ch.original.length === ch.paragraphs.length) {
      body += ch.paragraphs.map((p, j) => `<p class="orig">${escapeXml(ch.original[j])}</p>\n<p class="tr">${escapeXml(p)}</p>`).join('\n');
    } else if (book.bilingual && ch.original) {
      body += ch.original.map((p) => `<p class="orig">${escapeXml(p)}</p>`).join('\n') + '\n<hr/>\n'
        + ch.paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join('\n');
    } else {
      body += ch.paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join('\n');
    }
    zip.add(`OEBPS/${name}`, xhtml(title, body, lang));
    files.push({ name, title });
  });

  const nav = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeXml(lang)}" xml:lang="${escapeXml(lang)}">
<head><meta charset="utf-8"/><title>Contents</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<nav epub:type="toc" id="toc"><h1>Contents</h1>
<ol>
<li><a href="title.xhtml">${escapeXml(book.title)}</a></li>
${files.map((f) => `<li><a href="${f.name}">${escapeXml(f.title)}</a></li>`).join('\n')}
</ol>
</nav>
</body>
</html>`;
  zip.add('OEBPS/nav.xhtml', nav);

  const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${escapeXml(id)}"/><meta name="dtb:depth" content="1"/>
<meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
<docTitle><text>${escapeXml(book.title)}</text></docTitle>
<navMap>
<navPoint id="np0" playOrder="1"><navLabel><text>${escapeXml(book.title)}</text></navLabel><content src="title.xhtml"/></navPoint>
${files.map((f, i) => `<navPoint id="np${i + 1}" playOrder="${i + 2}"><navLabel><text>${escapeXml(f.title)}</text></navLabel><content src="${f.name}"/></navPoint>`).join('\n')}
</navMap>
</ncx>`;
  zip.add('OEBPS/toc.ncx', ncx);

  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${escapeXml(lang)}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">${escapeXml(id)}</dc:identifier>
<dc:title>${escapeXml(book.title)}</dc:title>
<dc:language>${escapeXml(lang)}</dc:language>
${book.author ? `<dc:creator>${escapeXml(book.author)}</dc:creator>` : ''}
${book.description ? `<dc:description>${escapeXml(book.description)}</dc:description>` : ''}
${book.sourceUrl ? `<dc:source>${escapeXml(book.sourceUrl)}</dc:source>` : ''}
<meta property="dcterms:modified">${modified}</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>
${files.map((f, i) => `<item id="c${i + 1}" href="${f.name}" media-type="application/xhtml+xml"/>`).join('\n')}
</manifest>
<spine toc="ncx">
<itemref idref="title"/>
<itemref idref="nav"/>
${files.map((f, i) => `<itemref idref="c${i + 1}"/>`).join('\n')}
</spine>
</package>`;
  zip.add('OEBPS/content.opf', opf);

  return zip.toBlob('application/epub+zip');
}
