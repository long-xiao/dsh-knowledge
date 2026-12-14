const HEADING_RE = /^#{1,6}\s/;
const NUM_SECTION_RE = /^#{0,2}\s*(?:第[一二三四五六七八九十百千\d]+[章节回]|[0-9]+(?:\.[0-9]+)+\s)/;
export function isHeadingLine(text) {
    const t = text.trim();
    return HEADING_RE.test(t) || NUM_SECTION_RE.test(t);
}
