const { lookup } = require('node:dns');
const { BlockList, isIP } = require('node:net');
const { Agent, fetch } = require('undici');
const { decodeEntities, officialUpdateVersion } = require('./parse');

const reserved = new BlockList();
for (const [address, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(address, bits);

const dispatcher = new Agent({ connect: {
    autoSelectFamily: false,
    lookup(host, options, callback) {
        lookup(host, { family: 4, all: true }, (error, addresses) => {
            if (error) return callback(error);
            const publicAddresses = addresses.filter(({ address }) => !reserved.check(address));
            if (!publicAddresses.length) return callback(new Error('공개 웹 주소만 사용할 수 있어요.'));
            if (options.all) return callback(null, publicAddresses);
            callback(null, publicAddresses[0].address, 4);
        });
    },
} });

function webUrl(value, base) {
    try {
        const url = new URL(value, base);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 512) return null;
        return url;
    } catch { return null; }
}

function videoId(url) {
    const host = url.hostname.replace(/^(?:www|m)\./, '');
    let id;
    if (host === 'youtu.be') id = url.pathname.split('/')[1];
    if (host === 'youtube.com') {
        id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:live|shorts|embed)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    }
    return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

// 유튜브 커뮤니티 게시물: /post/<id>, 예전 주소 /channel/<채널>/community?lb=<id> · /@<핸들>/community?lb=<id>
function youtubePostId(url) {
    if (url.hostname.replace(/^(?:www|m)\./, '') !== 'youtube.com') return null;
    const id = /^\/post\/([^/]+)\/?$/.exec(url.pathname)?.[1]
        ?? (/\/community\/?$/.test(url.pathname) ? url.searchParams.get('lb') : null);
    return /^[\w-]{10,64}$/.test(id ?? '') ? id : null;
}

// 스팀 공지 주소(상점 news/app/<앱>/view/<번호> · 커뮤니티 games/<앱>/announcements/detail/<번호>)를 언어 표시(?l=koreana) 없이 한 모양으로
function steamNewsKey(url) {
    const host = url.hostname.toLowerCase();
    const m = host === 'store.steampowered.com' ? /^\/news\/app\/(\d+)\/view\/(\d+)\/?$/.exec(url.pathname)
        : host === 'steamcommunity.com' ? /^\/games\/(\d+)\/announcements\/detail\/(\d+)\/?$/.exec(url.pathname) : null;
    return m ? `https://store.steampowered.com/news/app/${m[1]}/view/${m[2]}` : null;
}

function newsLinkKey(value) {
    const url = webUrl(value);
    if (!url) return null;
    const id = videoId(url);
    if (id) return `https://www.youtube.com/watch?v=${id}`;
    const post = youtubePostId(url);
    if (post) return `https://www.youtube.com/post/${post}`;
    const steam = steamNewsKey(url);
    if (steam) return steam;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
        if (/^utm_/i.test(key) || ['fbclid', 'gclid'].includes(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
}

// 공개 주소만 열고(리다이렉트도 하나씩 확인) 본문을 조각마다 onText 에 넘긴다.
// onText 가 true 를 돌려주거나 limit 바이트에 닿으면 멈추고, 마지막으로 연 주소를 돌려준다.
async function readPage(url, limit, onText) {
    const signal = AbortSignal.timeout(8_000);
    for (let redirects = 0; redirects <= 4; redirects++) {
        if (!url || url.port || isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.')) throw new Error('공개 웹 주소만 사용할 수 있어요.');
        const response = await fetch(url, { dispatcher, signal, redirect: 'manual', headers: { 'Accept-Language': 'ko-KR,ko;q=0.9' } });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (!location) break;
            url = webUrl(location, url);
            continue;
        }
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            break;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let bytes = 0;
        try {
            while (bytes < limit) {
                const { value, done } = await reader.read();
                if (done) break;
                const text = decoder.decode(value.subarray(0, limit - bytes), { stream: true });
                bytes += value.length;
                if (onText(text)) return url;
            }
            onText(decoder.decode());
        } finally { await reader.cancel(); }
        return url;
    }
    throw new Error('페이지를 읽을 수 없어요.');
}

async function readJson(url) {
    let content = '';
    await readPage(url, 512_000, text => { content += text; });
    return JSON.parse(content);
}

const PAGE_TAG_RE = /<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>|<title\b[^>]*>[^<]*<\/title\s*>/gi;
const TAG_OVERLAP = 16_000;   // 조각 경계에 걸친 태그를 놓치지 않도록 앞 조각 끝을 이만큼 겹쳐 본다
// 유튜브 게시물의 채널 이름: 메타 태그에는 없고 페이지 데이터(ytInitialData)의 authorText 에 있다(JSON 문자열)
const YT_AUTHOR_RE = /"authorText":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/;
const jsonText = s => { try { return JSON.parse(`"${s}"`); } catch { return s; } };

// 페이지 조각을 받으며 <title>·<meta> 태그만 모은다(페이지 전체를 메모리에 두지 않는다).
// 보통 페이지는 </head> 안에 제목이 있으면 거기서 멈추고, 유튜브 게시물처럼 첫 </head> 까지 제목이 없으면
// 제목과 이미지(유튜브 게시물은 채널 이름까지)를 찾을 때까지 계속 읽는다.
function metaCollector(url) {
    const tags = new Set();
    const wantAuthor = Boolean(youtubePostId(new URL(url)));
    let author;
    let tail = '';
    let headSeen = false;
    const html = () => [...tags].join('\n');
    const collect = text => { for (const [tag] of text.matchAll(PAGE_TAG_RE)) tags.add(tag); };
    return {
        html,
        author: () => author,
        push(text) {   // 더 읽지 않아도 되면 true
            const window = tail + text;
            tail = window.slice(-TAG_OVERLAP);
            if (wantAuthor && author === undefined) {
                const m = YT_AUTHOR_RE.exec(window);
                if (m) author = jsonText(m[1]);
            }
            const end = headSeen ? -1 : window.search(/<\/head\s*>/i);
            if (end < 0) collect(window);
            else {
                headSeen = true;
                collect(window.slice(0, end));
                if (!wantAuthor && pageMetadata(html(), url).title) return true;
                collect(window.slice(end));
            }
            const { title, imageUrl } = pageMetadata(html(), url);
            return Boolean(title && imageUrl && (!wantAuthor || author));
        },
    };
}

async function readMetadata(url) {
    const collector = metaCollector(url);
    const finalUrl = await readPage(url, 2_000_000, text => collector.push(text));
    const channel = collector.author();
    return { ...pageMetadata(collector.html(), finalUrl), ...(channel ? { channel } : {}) };
}

function stripGallerySuffix(title) {
    return title.replace(/\s+[-–—]\s+몬스터헌터 시리즈 마이너 갤러리$/, '');
}

function pageMetadata(html, url) {
    const meta = new Map();
    for (const [tag] of html.matchAll(/<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) {
        const attrs = Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
            .map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare]));
        const key = (attrs.property ?? attrs.name)?.toLowerCase();
        if (key && attrs.content && !meta.has(key)) meta.set(key, decodeEntities(attrs.content));
    }
    const title = meta.get('og:title') ?? meta.get('twitter:title') ?? decodeEntities(/<title\b[^>]*>([^<]*)<\/title\s*>/i.exec(html)?.[1] ?? '');
    const image = meta.get('og:image:secure_url') ?? meta.get('og:image') ?? meta.get('twitter:image');
    let cleanTitle = title.replace(/\s+/g, ' ').trim();
    if (/(^|\.)dcinside\.com$/i.test(new URL(url).hostname)) {
        cleanTitle = stripGallerySuffix(cleanTitle);
    }
    let imageUrl = image ? webUrl(image, url) : null;
    if (imageUrl && youtubePostId(new URL(url))) imageUrl = uncroppedYoutubeImage(imageUrl);
    return { title: cleanTitle, imageUrl: imageUrl?.href };
}

// 유튜브 게시물의 og:image 는 정사각형으로 잘린 미리보기(=s1380-c-fcrop64=…)라, 주소 끝 크기 설정을 바꿔 원본 비율로 받는다
function uncroppedYoutubeImage(url) {
    if (!/^yt3\.(?:ggpht|googleusercontent)\.com$/.test(url.hostname) || !url.pathname.includes('=')) return url;
    const next = new URL(url);
    next.pathname = url.pathname.replace(/=.*$/, '=s1600');
    next.search = '';
    return next;
}

async function resolveNewsLink(value) {
    const url = webUrl(value);
    if (!url) throw new Error('http:// 또는 https://로 시작하는 올바른 링크를 입력해 주세요.');
    const id = videoId(url);
    const post = id ? null : youtubePostId(url);
    const link = id || post ? newsLinkKey(value) : url.href;
    const label = id || post ? '유튜브' : /(^|\.)dcinside\.com$/i.test(url.hostname) ? '커뮤니티'
        : /(^|\.)(monsterhunter\.com|capcom\.com|steampowered\.com)$/i.test(url.hostname) ? '공식 소식' : '웹 소식';
    let metadata = {};
    const ver = officialUpdateVersion(link);
    try {
        if (id) {
            const endpoint = new URL('https://www.youtube.com/oembed');
            endpoint.search = new URLSearchParams({ url: link, format: 'json' });
            const result = await readJson(endpoint);
            metadata = { title: result.title, imageUrl: webUrl(result.thumbnail_url)?.href, ...(result.author_name ? { channel: String(result.author_name) } : {}) };
        } else if (!ver) {   // 공식 업데이트 페이지는 og 제목이 모든 버전에 같은 'Update Information…'이라 읽지 않는다(카드 내용은 watcher 가 공식 페이지에서 따로 읽는다)
            metadata = await readMetadata(post ? new URL(link) : url);
        }
    } catch { /* 제목은 관리자 입력으로 보완할 수 있다. */ }
    // 공식 업데이트 페이지는 주소의 버전으로 제목을 만든다(관리자가 제목을 쓰면 그게 우선).
    if (ver && !metadata.title) metadata.title = `Ver.${ver} 업데이트`;
    // youtube: 'video' | 'post' — 자동 감지한 유튜브 카드와 같은 모양으로 올리는 데 쓴다(channel: 채널 이름, 못 읽으면 없음)
    return { ...metadata, url: link, label, ...(id ? { youtube: 'video' } : post ? { youtube: 'post' } : {}) };
}

module.exports = { newsLinkKey, pageMetadata, metaCollector, resolveNewsLink, stripGallerySuffix };
