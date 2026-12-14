import { createHash } from 'node:crypto';
const CJK_RANGES = [
    [
        0x4E00,
        0x9FFF
    ],
    [
        0x3400,
        0x4DBF
    ],
    [
        0xF900,
        0xFAFF
    ],
    [
        0x20000,
        0x2A6DF
    ],
    [
        0x2A700,
        0x2B73F
    ],
    [
        0x2B740,
        0x2B81F
    ],
    [
        0x2B820,
        0x2CEAF
    ],
    [
        0x2CEB0,
        0x2EBEF
    ],
    [
        0x2EBF0,
        0x2EE5F
    ],
    [
        0x30000,
        0x3134F
    ],
    [
        0x31350,
        0x323AF
    ],
    [
        0x2F800,
        0x2FA1F
    ]
];
const CJK_RE_CHAR_CLASS = '0-9a-z' + '\\u3400-\\u4DBF' + '\\u4E00-\\u9FFF' + '\\uF900-\\uFAFF' + '\\u{20000}-\\u{2A6DF}' + '\\u{2A700}-\\u{2B73F}' + '\\u{2B740}-\\u{2B81F}' + '\\u{2B820}-\\u{2CEAF}' + '\\u{2CEB0}-\\u{2EBEF}' + '\\u{2EBF0}-\\u{2EE5F}' + '\\u{30000}-\\u{3134F}' + '\\u{31350}-\\u{323AF}' + '\\u{2F800}-\\u{2FA1F}';
export function isCjk(ch) {
    const o = ch.codePointAt(0) ?? 0;
    if (o >= 0x4E00 && o <= 0x9FFF) return true;
    return CJK_RANGES.slice(1).some(([lo, hi])=>o >= lo && o <= hi);
}
const MAX_SHORT_WORD_LEN = 6;
const ASCII_WORD_RE = /[A-Za-z0-9_]{2,}/g;
const CJK_PUNCT_MAP = {
    '，': ',',
    '、': ',',
    '：': ':',
    '；': ';',
    '（': '(',
    '）': ')',
    '「': '[',
    '」': ']',
    '『': '[',
    '』': ']',
    '【': '[',
    '】': ']',
    '《': '《',
    '》': '》',
    '〈': '〈',
    '〉': '〉',
    '…': '…',
    '——': '——',
    '～': '~',
    '·': '·'
};
function translatePunct(text) {
    let out = '';
    for (const ch of text){
        out += CJK_PUNCT_MAP[ch] ?? ch;
    }
    return out;
}
export function tokenizeCjkNgram(text) {
    const tokens = [];
    let run = [];
    const flush = ()=>{
        const n = run.length;
        if (n === 0) return;
        const seen = new Set();
        if (n >= 2 && n <= MAX_SHORT_WORD_LEN) {
            const full = run.join('');
            tokens.push(full);
            seen.add(full);
        }
        if (n >= 2) {
            for (const gramLen of [
                2,
                3,
                4
            ]){
                if (gramLen > n) break;
                for(let i = 0; i <= n - gramLen; i++){
                    const gram = run.slice(i, i + gramLen).join('');
                    if (!seen.has(gram)) {
                        seen.add(gram);
                        tokens.push(gram);
                    }
                }
            }
        } else if (n === 1) {
            tokens.push(run[0]);
        }
        run = [];
    };
    for (const ch of text){
        if (isCjk(ch)) {
            run.push(ch);
        } else {
            flush();
        }
    }
    flush();
    return tokens;
}
const CJK_STOP_WORDS = new Set([
    '的',
    '了',
    '在',
    '是',
    '有',
    '和',
    '就',
    '不',
    '都',
    '也',
    '着',
    '与',
    '及',
    '等',
    '或',
    '但',
    '而',
    '为',
    '以',
    '于',
    '被',
    '把',
    '让',
    '给',
    '向',
    '从',
    '对',
    '将',
    '还',
    '只',
    '又',
    '再',
    '更',
    '最',
    '之',
    '地',
    '得',
    '我',
    '你',
    '他',
    '她',
    '它',
    '我们',
    '你们',
    '他们',
    '她们',
    '它们',
    '自己',
    '大家',
    '别人',
    '什么',
    '怎么',
    '为什么',
    '哪里',
    '谁',
    '多少',
    '怎样',
    '如何',
    '何时',
    '因为',
    '所以',
    '因此',
    '于是',
    '但是',
    '然而',
    '不过',
    '如果',
    '那么',
    '虽然',
    '尽管',
    '即使',
    '除非',
    '除了',
    '无论',
    '不管',
    '不论',
    '而且',
    '并且',
    '以及',
    '或者',
    '还是',
    '否则',
    '不然',
    '不但',
    '不仅',
    '因而',
    '从而',
    '关于',
    '对于',
    '至于',
    '由于',
    '鉴于',
    '基于',
    '可以',
    '可能',
    '应该',
    '能够',
    '需要',
    '必须',
    '不可',
    '不能',
    '不会',
    '不得',
    '不要',
    '不必',
    '没有',
    '未',
    '别',
    '这',
    '那',
    '这个',
    '那个',
    '这些',
    '那些',
    '这样',
    '那样',
    '如此',
    '一些',
    '其',
    '很',
    '太',
    '非常',
    '十分',
    '已经',
    '正在',
    '曾经',
    '现在',
    '然后',
    '以后',
    '之后',
    '之前',
    '一直',
    '始终',
    '起来',
    '下去',
    '出来',
    '过去',
    '下来',
    '上去',
    '进来',
    '便',
    '却',
    '到',
    '会',
    '要',
    '能',
    '跟',
    '同',
    '并',
    '按',
    '当',
    '比',
    '为了',
    '作为',
    '第'
]);
const EN_STOP_WORDS = new Set([
    'a',
    'about',
    'above',
    'after',
    'again',
    'against',
    'all',
    'am',
    'an',
    'and',
    'any',
    'are',
    "aren't",
    'as',
    'at',
    'be',
    'because',
    'been',
    'before',
    'being',
    'below',
    'between',
    'both',
    'but',
    'by',
    "can't",
    'cannot',
    'could',
    "couldn't",
    'did',
    "didn't",
    'do',
    'does',
    "doesn't",
    'doing',
    "don't",
    'down',
    'during',
    'each',
    'few',
    'for',
    'from',
    'further',
    'had',
    "hadn't",
    'has',
    "hasn't",
    'have',
    "haven't",
    'having',
    'he',
    "he'd",
    "he'll",
    "he's",
    'her',
    'here',
    "here's",
    'hers',
    'herself',
    'him',
    'himself',
    'his',
    'how',
    "how's",
    'i',
    "i'd",
    "i'll",
    "i'm",
    "i've",
    'if',
    'in',
    'into',
    'is',
    "isn't",
    'it',
    "it's",
    'its',
    'itself',
    "let's",
    'me',
    'more',
    'most',
    "mustn't",
    'my',
    'myself',
    'no',
    'nor',
    'not',
    'of',
    'off',
    'on',
    'once',
    'only',
    'or',
    'other',
    'ought',
    'our',
    'ours',
    'ourselves',
    'out',
    'over',
    'own',
    'same',
    "shan't",
    'she',
    "she'd",
    "she'll",
    "she's",
    'should',
    "shouldn't",
    'so',
    'some',
    'such',
    'than',
    'that',
    "that's",
    'the',
    'their',
    'theirs',
    'them',
    'themselves',
    'then',
    'there',
    "there's",
    'these',
    'they',
    "they'd",
    "they'll",
    "they're",
    "they've",
    'this',
    'those',
    'through',
    'to',
    'too',
    'under',
    'until',
    'up',
    'very',
    'was',
    "wasn't",
    'we',
    "we'd",
    "we'll",
    "we're",
    "we've",
    'were',
    "weren't",
    'what',
    "what's",
    'when',
    "when's",
    'where',
    "where's",
    'which',
    'while',
    'who',
    "who's",
    'whom',
    'why',
    "why's",
    'with',
    "won't",
    'would',
    "wouldn't",
    'you',
    "you'd",
    "you'll",
    "you're",
    "you've",
    'your',
    'yours',
    'yourself',
    'yourselves',
    'boy',
    'can',
    'day',
    'first',
    'get',
    'good',
    'great',
    'just',
    'know',
    'like',
    'long',
    'make',
    'many',
    'may',
    'might',
    'much',
    'never',
    'new',
    'now',
    'old',
    'one',
    'said',
    'say',
    'see',
    'shall',
    'still',
    'take',
    'tell',
    'think',
    'time',
    'try',
    'two',
    'use',
    'want',
    'way',
    'well',
    'will'
]);
export function ftsTokens(text) {
    const translated = translatePunct(text);
    const tokens = [];
    for (const t of tokenizeCjkNgram(translated))tokens.push(t);
    for (const m of translated.matchAll(ASCII_WORD_RE)){
        tokens.push(m[0].toLowerCase());
    }
    return tokens.filter((t)=>!CJK_STOP_WORDS.has(t) && !EN_STOP_WORDS.has(t));
}
function buildMatchClauses(tokens, maxTokens) {
    const safe = [];
    const seen = new Set();
    for (const t of tokens){
        const escaped = t.replaceAll('"', '""');
        if (!escaped || seen.has(escaped)) continue;
        seen.add(escaped);
        safe.push(`"${escaped}"`);
        if (safe.length >= maxTokens) break;
    }
    return safe;
}
export function buildMatchQuery(tokens, maxTokens = 64) {
    const clauses = buildMatchClauses(tokens, maxTokens);
    return clauses.join(' OR ');
}
export function buildMatchAll(tokens, maxTokens = 16) {
    const clauses = buildMatchClauses(tokens, maxTokens);
    return clauses.join(' AND ');
}
export function queryTerms(rawQuery) {
    const q = rawQuery.trim();
    if (!q) return [];
    const parts = q.split(/\s+/).map((p)=>p.trim()).filter((p)=>p.length > 0);
    return parts.length > 0 ? parts : [
        q
    ];
}
export function buildMatchExpression(rawQuery, opts) {
    const mustClauses = [];
    for (const t of opts.mustTerms){
        const clause = buildMatchAll(ftsTokens(t));
        if (clause) mustClauses.push(clause.includes(' AND ') ? `(${clause})` : clause);
    }
    let queryClause = '';
    if (opts.queryMode === 'and') {
        const parts = queryTerms(rawQuery);
        const qClauses = [];
        for (const p of parts){
            const clause = buildMatchAll(ftsTokens(p));
            if (!clause) continue;
            qClauses.push(clause.includes(' AND ') ? `(${clause})` : clause);
        }
        queryClause = qClauses.join(' AND ');
    } else {
        queryClause = buildMatchQuery(ftsTokens(rawQuery), opts.maxTokens ?? 64);
    }
    const clauses = [
        ...mustClauses,
        ...queryClause ? [
            queryClause
        ] : []
    ].filter(Boolean);
    if (clauses.length === 0) return '';
    if (clauses.length === 1) return clauses[0] ?? '';
    return clauses.map((c)=>c.includes(' OR ') || c.includes(' AND ') ? `(${c})` : c).join(' AND ');
}
export function markdownToPlain(md) {
    const outLines = [];
    for (const raw of md.split('\n')){
        const line = raw.trim();
        if (!line) {
            outLines.push('');
            continue;
        }
        let l = line.replace(/^#{1,6}\s+/, '');
        l = l.replace(/`([^`]*)`/g, '$1');
        l = l.replace(/\[(.*?)\]\((.*?)\)/g, '[$1]');
        l = l.replaceAll('**', '').replaceAll('__', '').replaceAll('*', '');
        outLines.push(l);
    }
    return outLines.join('\n').trim() + '\n';
}
export function parseFrontmatter(md) {
    const lines = md.split('\n');
    if (lines.length === 0 || (lines[0] ?? '').trim() !== '---') return {};
    const fm = {};
    for (const line of lines.slice(1)){
        if (line.trim() === '---') break;
        const idx = line.indexOf(':');
        if (idx !== -1) {
            const k = line.slice(0, idx).trim();
            fm[k] = line.slice(idx + 1).trim().replace(/^"|"$/g, '');
        }
    }
    return fm;
}
export function stripFrontmatter(md) {
    if (!md.startsWith('---')) return md;
    let idx = 3;
    for(;;){
        const pos = md.indexOf('\n---', idx);
        if (pos === -1) return md;
        const after = pos + 4;
        if (after === md.length || md[after] === '\n') {
            return md.slice(after).replace(/^\r?\n/, '');
        }
        idx = pos + 1;
    }
}
export function stableHash(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
const VERSION_RE = /\bV(\d+)\b/i;
export function deriveSourceVersion(name, title) {
    const match = VERSION_RE.exec(title) ?? VERSION_RE.exec(name);
    const num = match?.[1];
    if (num) return `v${num}`;
    return 'current';
}
export function normalizeAliasText(text) {
    const normalized = text.normalize('NFKC').toLowerCase();
    const re = new RegExp(`[^${CJK_RE_CHAR_CLASS}]+`, 'gu');
    return normalized.replace(re, '');
}
