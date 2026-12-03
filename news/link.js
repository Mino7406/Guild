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
    const steam = steamNewsKey(url);
    if (steam) return steam;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
        if (/^utm_/i.test(key) || ['fbclid', 'gclid'].includes(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
}

async function readPage(url) {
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
        let content = '';
        try {
            while (bytes < 512_000) {
                const { value, done } = await reader.read();
                if (done) break;
                content += decoder.decode(value.subarray(0, 512_000 - bytes), { stream: true });
                bytes += value.length;
                if (/<\/head\s*>/i.test(content)) break;
            }
        } finally { await reader.cancel(); }
        return { content: content + decoder.decode(), url };
    }
    throw new Error('페이지를 읽을 수 없어요.');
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
    return { title: cleanTitle, imageUrl: image ? webUrl(image, url)?.href : undefined };
}

async function resolveNewsLink(value) {
    const url = webUrl(value);
    if (!url) throw new Error('http:// 또는 https://로 시작하는 올바른 링크를 입력해 주세요.');
    const id = videoId(url);
    const link = id ? newsLinkKey(value) : url.href;
    const label = id ? '유튜브' : /(^|\.)dcinside\.com$/i.test(url.hostname) ? '커뮤니티'
        : /(^|\.)(monsterhunter\.com|capcom\.com|steampowered\.com)$/i.test(url.hostname) ? '공식 소식' : '웹 소식';
    let metadata = {};
    const ver = officialUpdateVersion(link);
    try {
        if (id) {
            const endpoint = new URL('https://www.youtube.com/oembed');
            endpoint.search = new URLSearchParams({ url: link, format: 'json' });
            const { content } = await readPage(endpoint);
            const result = JSON.parse(content);
            metadata = { title: result.title, imageUrl: webUrl(result.thumbnail_url)?.href };
        } else if (!ver) {   // 공식 업데이트 페이지는 og 제목이 모든 버전에 같은 'Update Information…'이라 읽지 않는다(카드 내용은 watcher 가 공식 페이지에서 따로 읽는다)
            const page = await readPage(url);
            metadata = pageMetadata(page.content, page.url);
        }
    } catch { /* 제목은 관리자 입력으로 보완할 수 있다. */ }
    // 공식 업데이트 페이지는 주소의 버전으로 제목을 만든다(관리자가 제목을 쓰면 그게 우선).
    if (ver && !metadata.title) metadata.title = `Ver.${ver} 업데이트`;
    return { ...metadata, url: link, label };
}

module.exports = { newsLinkKey, pageMetadata, resolveNewsLink, stripGallerySuffix };
