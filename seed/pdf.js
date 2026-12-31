export function minimalPdf(title) {
    const content = `BT /F1 12 Tf 72 720 Td (${title.replace(/[()\\]/g, "")}) Tj ET`;
    const objects = [
        "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n",
        "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n",
        "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n",
        `4 0 obj<< /Length ${content.length} >>stream\n${content}\nendstream\nendobj\n`,
        "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n",
    ];
    let offset = 9;
    const offsets = [0];
    let body = "%PDF-1.1\n";
    for (const obj of objects) {
        offsets.push(offset);
        body += obj;
        offset += obj.length;
    }
    const xrefStart = body.length;
    let xref = `xref\n0 6\n0000000000 65535 f \n`;
    for (let i = 1; i <= 5; i += 1) {
        xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    body += xref;
    body += `trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    return Buffer.from(body, "utf8");
}
