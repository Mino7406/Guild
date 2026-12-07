// 몬스터 헌터 와일즈(어센던스 포함) 소식을 지켜보다가 새 소식이 올라오면 #와일즈_소식 채널에 카드로 올린다.
//
// 출처 세 곳
//  - officialsite : 공식 업데이트 사이트의 업데이트 정보 일람(브라우저 UA 로 읽는다, 윤수봇과 같은 방식) — 3분마다
//  - official : 점검 공지·패치노트(스팀 공개 공지 목록의 캡콤 한국어 공지) — 3분마다
//  - reframework : REFramework-nightly GitHub 새 릴리즈 — 5분마다
//  - youtube  : 캡콤아시아 업로드 목록 (YouTube Data API, 키는 .env 의 YOUTUBE_API_KEY) — 5분마다
//  - dc       : 디시 몬갤 "공식" 말머리 글 중 와일즈 소식 — 5분마다 (제목으로 분류, 행사 글은 본문에서 와일즈 참여 확인)
//
// 호스팅(RAM 384MB / 1 vCPU)에 맞춘 설계:
//  - 추가 패키지 없음(Node 내장 fetch + 정규식/JSON).
//  - 출처를 동시에 읽지 않고 시작 시각을 엇갈리게 한 뒤 하나씩 차례로 읽는다. 응답은 읽고 바로 버린다(크기 제한 있음).
//  - 저장은 출처마다 '이미 본 글' 키 300개 + 최근 보낸 제목 30개뿐(수 KB).
//
// 도배·오작동 방지:
//  - 처음 보는 출처는 지금 올라와 있는 글을 전부 '이미 본 것'으로만 기억하고 올리지 않는다.
//  - 목록이 비어 읽히면 실패로 본다. 새 글이 한꺼번에 너무 많이 보이면 구조 변경으로 보고 기억만 한다.
//  - 전송에 성공한 글만 '알림 완료'로 기록한다. 읽기에 실패하면 간격을 점점 늘린다(최대 6배).
//  - 다른 출처가 같은 소식을 이미 올렸으면(제목이 많이 겹침, 24시간 안) 올리지 않는다.

const {
    AttachmentBuilder, ContainerBuilder, SectionBuilder, TextDisplayBuilder, ThumbnailBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder,
    ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} = require('discord.js');
const parse = require('./parse');
const { newsLinkKey, resolveNewsLink, stripGallerySuffix } = require('./link');

const NEWS_CHANNEL_ID = '1241760636573323295'; // 몬스터헌터 와일즈 서버 #와일즈_소식

const TICK_MS = 30_000;   // 어느 출처가 확인할 차례인지 보는 주기(비교만 해서 거의 공짜). 알림이 최대 이만큼만 늦도록 짧게 둔다
const STAGGER_MS = 20_000;
const MAX_BACKOFF = 6;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_CHARS = 3_000_000;
const MAX_SEEN = 300;
const RECENT_KEEP = 300;                         // 보낸 제목 기억(한 건에 수십 바이트라 부담 없음)
const RECENT_WINDOW_MS = 14 * 24 * 60 * 60_000;  // 출처가 달라도 2주 안에 같은 소식이 다시 올라오면 올리지 않는다(다음날·며칠 뒤 재탕 방지)
const ACCENT = 0xd9822b;   // 공식(스팀 공지)
// 출처별 띠 색: 디시(디시인사이드 파랑)·유튜브(빨강)·깃허브(짙은 회색)
const ACCENTS = { official: ACCENT, dc: 0x3b4890, youtube: 0xff0000, reframework: 0x24292f };

const MAINT_VERSION_PREFIX = 'maint:';   // 공식 점검 안내의 버전 기록 이름(패치노트 버전과 섞이지 않게)

class EmptyListError extends Error {}

// ── 가져오기 ───────────────────────────────────────────────────
const USER_AGENT = process.env.NEWS_USER_AGENT || 'Mozilla/5.0 (compatible; GuildBot/1.0)';
async function fetchText(url, headers = {}) {
    const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ko-KR,ko;q=0.9', ...headers },
        redirect: 'follow',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
        // 원인을 로그에서 볼 수 있게 JSON 오류 사유(예: 구글 API의 "API key not valid")를 짧게 덧붙인다. 키 값은 응답에 들어 있지 않다.
        let detail = '';
        try { detail = String(JSON.parse((await res.text()).slice(0, 4000))?.error?.message ?? '').replace(/\s+/g, ' ').slice(0, 120); } catch { /* JSON 이 아니면 사유 없음 */ }
        const err = new Error(detail ? `HTTP ${res.status} (${detail})` : `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    if (Number(res.headers.get('content-length')) > MAX_BODY_CHARS) throw new Error('응답이 너무 큼');
    const text = await res.text();
    if (text.length > MAX_BODY_CHARS) throw new Error('응답이 너무 큼');
    return text;
}

// 공식 업데이트 사이트(info.monsterhunter.com)는 봇 이름이 든 User-Agent(GuildBot)나 UA 없는 요청을 403으로 막고, 브라우저 UA 는 열어 준다.
// 윤수봇이 같은 서버에서 이 방식으로 읽고 있다(같은 서버에서 GuildBot UA 403 / 브라우저 UA 200 확인).
const BROWSER_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' };
const fetchOfficial = url => fetchText(url, BROWSER_HEADERS);
const OFFICIAL_LABEL = 'Update Information';
const OFFICIAL_SITE = { id: 'officialsite', label: OFFICIAL_LABEL };
const officialPageUrl = version => `${parse.OFFICIAL_BASE}Ver.${version}.html`;   // 내용은 언제나 한국어 페이지에서 읽는다
// 공식 업데이트 한 버전의 카드 내용. page: 상세 페이지(parse.parseOfficialUpdate), list: 업데이트 일람의 한 줄(상세를 못 읽었을 때 배포일·종류를 여기서).
// 스팀 공지 카드와 같은 모양: 맨 윗줄 '패치노트 · Update Information', 요약(앞 항목 3개), '배포일 · 종류' 줄, 공식 아이콘.
function officialUpdateVerdict(version, url, { page, list } = {}) {
    const day = text => String(text ?? '').match(/\d{4}년\s*\d{1,2}월\s*\d{1,2}일(?:\([^)]*\))?/)?.[0] ?? null;
    const date = day(page?.dateText) ?? day(list?.dateText);
    const kinds = page?.kinds?.length ? page.kinds : list?.kinds ?? [];
    return {
        include: true, kind: parse.PATCH_KIND, title: `Ver.${version} 업데이트`, detail: page?.summary || null,
        note: [date && `배포일 ${date}`, ...kinds].filter(Boolean).join(' · '),
        sourceLabel: OFFICIAL_LABEL, emojiSource: 'official', url,
        versions: [version], versionTier: 'official', merge: true,
    };
}

// 본문 근거(링크·첨부·글자 수) — 개념글 알림의 낚시글 거르기에 쓴다. 실패해도 판단만 못 할 뿐 알림 자체에는 영향이 없다.
function evidenceOf(html) {
    if (!html) return null;   // 본문을 못 읽은 경우: 근거를 알 수 없음(빈 근거와 구분)
    try { return parse.dcEvidence(html); } catch { return null; }
}
// 디시 원글의 첫 사진(있으면)과 작성자. 사진을 못 찾아도 알림 판단에는 영향이 없다.
function imageOf(html) {
    try {
        const { author, images } = parse.dcPostInfo(html ?? '');
        return images.length ? { image: images[0], author } : {};
    } catch { return {}; }
}
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
// 디시 사진은 Referer 가 있어야 내려받아진다. 파일 종류는 앞부분 바이트로 알아본다(응답 형식이 octet-stream 으로 온다).
async function downloadImage(url) {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Referer: 'https://gall.dcinside.com/' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > IMAGE_MAX_BYTES) throw new Error('사진이 너무 큼');
    const ext = buf.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpg' : buf.subarray(1, 4).toString() === 'PNG' ? 'png' : buf.subarray(0, 3).toString() === 'GIF' ? 'gif' : buf.subarray(8, 12).toString() === 'WEBP' ? 'webp' : null;
    if (!ext) throw new Error('이미지 형식이 아님');
    return { buf, name: `dc-image.${ext}` };
}

// ── 출처 정의 ──────────────────────────────────────────────────
// load(): 글 목록. decide(entry): { include, kind?, note? } 또는 Promise. maxFresh: 한 번에 이보다 많은 새 글이 보이면 구조 변경으로 본다.
const DC_LIST = 'https://gall.dcinside.com/mgallery/board/lists/?id=capcommh&sort_type=N&search_head=140&page=1';
// 개념글(말머리 구분 없이 추천을 많이 받은 글) 목록: [공식] 말머리가 아닌 [일반] 글(예: 새 곡 공개)이라도 개념글이 되면 알리기 위해 함께 본다.
const DC_BEST_LIST = 'https://gall.dcinside.com/mgallery/board/lists/?id=capcommh&sort_type=N&exception_mode=recommend&page=1';

function buildSources(env = process.env) {
    const sources = [
        {
            // 공식 업데이트 사이트의 '업데이트 정보 일람'(한 버전에 한 줄). 새 버전이 보이면 상세 페이지에서 배포일·주요 내용을 읽어 카드로 올린다.
            // 같은 버전의 스팀 한국어 공지가 뒤에 오면 이미 상세까지 알린 버전이라 건너뛰고, 먼저 나간 디시 제보 카드가 있으면 그 카드를 이 내용으로 고친다.
            id: OFFICIAL_SITE.id, pollMs: 3 * 60_000, maxFresh: 3, noDedup: true, maxAgeMs: 7 * 24 * 60 * 60_000, label: OFFICIAL_LABEL,
            statusLabel: `${OFFICIAL_LABEL} · 공식 사이트`,
            load: async () => parse.parseOfficialList(await fetchOfficial(parse.OFFICIAL_BASE)),
            decide: async (e, io = {}) => {
                const version = parse.officialUpdateVersion(e.url);
                if (!version) return { include: false, reason: '업데이트 페이지 주소가 아님' };
                // 상세를 못 읽어도 일람의 배포일·종류로 올린다(알림이 늦어지는 것보다 낫다)
                const page = await (io.fetchText ?? fetchOfficial)(e.url).then(parse.parseOfficialUpdate).catch(() => null);
                return officialUpdateVerdict(version, e.url, { page, list: e });
            },
        },
        {
            // 스팀 공개 공지 목록(한국어): 점검 안내와, 공식 사이트보다 먼저 올라온 패치노트를 받는다.
            id: 'official', pollMs: 3 * 60_000, maxFresh: 3, noDedup: true, maxAgeMs: 7 * 24 * 60 * 60_000, label: OFFICIAL_LABEL,
            statusLabel: `${OFFICIAL_LABEL} · 스팀 공지`,
            load: async () => parse.parseSteamEvents(await fetchText(parse.STEAM_EVENTS_API)),
            decide: e => {
                const c = parse.classifySteam(e.title);
                if (!c.include) return { include: false, defer: c.defer, reason: c.reason };
                // 영문뿐인 공지는 한글 제목으로 바꿔 올리고 본문 요약은 싣지 않는다. 그 외에는 공식 사이트 목록과 같은 종류 표시(주요 추가 요소·오류 수정·밸런스 조정)를 붙인다
                const note = [e.dateText && `배포일 ${e.dateText}`, ...(c.englishOnly ? ['한글 본문 미제공(영문 공지)'] : e.tags)].filter(Boolean).join(' · ');
                // 점검 안내는 패치노트와 다른 소식이라 점검 전용 이름(maint:1.043)으로 기록한다. 같은 버전 번호로 기록하면 뒤에 올라오는 패치노트가 '이미 알린 버전'으로 빠진다.
                const versions = parse.versionsOf(c.titleKo ?? e.title).map(v => (c.kind.id === 'maintenance' ? MAINT_VERSION_PREFIX + v : v));
                return {
                    include: true, kind: c.kind, title: c.titleKo, detail: c.englishOnly ? null : e.summary, note,
                    // 이미 디시 기반으로 알린 버전이면 새 메시지 대신 그 카드를 상세 내용으로 고친다
                    versions, versionTier: 'official', merge: true, englishOnly: !!c.englishOnly,
                };
            },
        },
        {
            id: 'dc', pollMs: 2 * 60_000, maxFresh: 10, maxAgeMs: 36 * 60 * 60_000, label: '몬스터헌터 시리즈 갤러리 ⓜ',
            statusLabel: '몬스터헌터 시리즈 갤러리 ⓜ · 공식 말머리',
            load: async () => parse.parseDcList(await fetchText(DC_LIST)),
            decide: async (e, io = {}) => {
                const getHtml = io.fetchText ?? fetchText;   // 테스트 미리보기에서는 가짜 본문을 넣어 같은 코드를 통과시킨다
                const c = parse.classifyTitle(e.title);
                if (c.action === 'skip') return { include: false, reason: c.reason };
                const isPatch = c.action === 'include' && c.kind.id === 'patch';
                // 행사 글(와일즈 참여 확인)과 패치노트 글(공식 링크 확인)만 원글 본문을 읽는다
                // 행사·패치 글은 내용 확인용으로 꼭 읽어야 하고(실패하면 던진다), 그 밖의 글은 사진을 찾기 위해서만 읽는다(실패해도 사진 없이 올린다)
                const html = c.action === 'checkBody' || isPatch ? await getHtml(e.url) : await getHtml(e.url).catch(() => null);
                if (c.action === 'checkBody') {
                    const r = parse.confirmBody(parse.parseDcBody(html));
                    if (!r.include) return { include: false, reason: r.reason };
                }
                if (isPatch) {
                    // 원글에 공식 업데이트 페이지 링크가 있으면 공식으로 표기하고 버튼을 공식 페이지로 건다.
                    // (자세한 내용은 공식 사이트 일람이나 스팀 한국어 공지에서 새 버전을 보면 이 카드에 이어서 채운다)
                    const link = parse.findOfficialUpdateLink(html);
                    if (link) {
                        return {
                            include: true, kind: c.kind, title: `업데이트 개요 (Ver.${link.version})`, sourceLabel: 'Update Information', emojiSource: 'official',
                            url: link.url, note: '디시 제보로 먼저 확인 · 공식 페이지 링크 포함',
                            versions: [link.version], versionTier: 'official', merge: true, mergeFrom: 'fan',
                        };
                    }
                    // 링크 없이 사진뿐이면 버튼(내용 보기)이 디시 원글로 간다
                    return { include: true, kind: c.kind, versions: parse.versionsOf(e.title), versionTier: 'fan', ...imageOf(html) };
                }
                return { include: true, kind: c.kind, ...imageOf(html), evidence: evidenceOf(html) };
            },
        },
    ];
    // 디시 개념글: 공식 말머리 목록과 같은 분류 규칙을 쓰고, 같은 소식은 기존 중복 방지가 거른다.
    // 처음 켤 때 최근 12시간 안의 글은 '이미 본 글'로 치지 않고 규칙에 따라 판단한다(이번에 놓친 글을 알리기 위해).
    const dcSource = sources.find(x => x.id === 'dc');
    const deferCount = new Map();   // 글별 보류 횟수
    sources.splice(sources.indexOf(dcSource) + 1, 0, {
        ...dcSource, id: 'dcbest', statusLabel: '몬스터헌터 시리즈 갤러리 ⓜ · 개념글', pollMs: 5 * 60_000, maxFresh: 5, seedAnnounceMs: 12 * 60 * 60_000,
        load: async () => parse.parseDcList(await fetchText(DC_BEST_LIST)),
        decide: async (e, io) => {
            const v = await dcSource.decide(e, io);
            if (!v.include) return v;
            // 개념글에는 잡담·토론도 많아서, 점검·패치·신규 콘텐츠·행사처럼 소식 키워드로 분류되는 글만 올린다('일반 소식'으로만 분류되는 글은 제외)
            if (v.kind?.id === 'news') return { include: false, reason: '개념글이지만 소식 키워드 없음' };
            // 점수제: 공식 링크·공식) 제목·날짜가 있으면 가점, 잡담·어그로 말투나 근거 없음은 감점(자세한 기준은 parse.dcNewsScore). 기준 점수에 못 미치면 올리지 않는다.
            // 본문을 읽지 못했으면(디시 일시 차단·오류) 근거를 알 수 없어 섣불리 버리지 않고 다음 확인 때 다시 판단한다(오래되면 나이 검사에서 포기).
            if (!v.evidence) {
                const n = (deferCount.get(e.key) ?? 0) + 1;
                deferCount.set(e.key, n);
                if (deferCount.size > 500) deferCount.delete(deferCount.keys().next().value);
                return n <= 3 ? { include: false, defer: true, reason: '본문을 읽지 못해 보류' } : { include: false, reason: '본문을 계속 읽지 못해 제외(너무 큰 글 등)' };   // 큰 글을 5분마다 다시 받지 않도록 3번까지만
            }
            let r;
            try { r = parse.dcNewsScore(e.title, v.evidence); } catch (err) { return { include: false, reason: `점수 계산 오류: ${err.message}` }; }   // 점수 계산이 터져도 다른 글 처리는 계속된다
            if (!r.pass) return { include: false, reason: `개념글 점수 미달(${r.score}): ${r.reasons.join(', ')}` };
            return { ...v, emojiSource: v.emojiSource ?? 'dc' };
        },
    });
    // REFramework 새 릴리즈: 와일즈 모드 도구라 새 빌드가 나오면 바로 알린다. 다른 출처와 겹칠 일이 없어 중복 검사는 하지 않는다.
    // (GitHub 무인증 한도는 시간당 60회 — 5분마다 확인하면 12회)
    sources.push({
        id: 'reframework', pollMs: 3 * 60_000, maxFresh: 5, noDedup: true, maxAgeMs: 3 * 24 * 60 * 60_000, label: 'REFramework (GitHub)',
        load: async () => parse.parseGithubReleases(await fetchText(parse.REFRAMEWORK_API, { Accept: 'application/vnd.github+json' })),
        decide: e => ({
            include: true,
            kind: { id: 'release', label: '새 릴리즈' },
            note: [e.tag && e.tag !== e.title ? e.tag : null, e.prerelease ? '프리릴리즈' : null].filter(Boolean).join(' · '),
            detail: e.summary,
        }),
    });
    // 붙여 넣을 때 딸려 온 줄바꿈·공백·따옴표가 키에 섞여도 동작하도록 키에 쓸 수 없는 글자는 뺀다(유튜브 API 키는 영문·숫자·_·- 만 쓴다)
    const ytKey = String(env.YOUTUBE_API_KEY ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    if (ytKey) {
        sources.push({
            id: 'youtube', pollMs: 3 * 60_000, maxFresh: 5, maxAgeMs: 3 * 24 * 60 * 60_000, label: '캡콤아시아 유튜브',
            load: async () => parse.parseYoutubePlaylist(await fetchText(
                `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=10&playlistId=${parse.YT_UPLOADS_PLAYLIST}`,
                { 'x-goog-api-key': ytKey }, // 키는 주소가 아니라 헤더로 보낸다(오류 로그에 안 남도록)
            )),
            decide: e => {
                const c = parse.classifyYoutube(e.title);
                return c.include
                    ? { include: true, kind: { id: 'video', label: '새 영상' }, videoCard: true }
                    : { include: false, reason: c.reason };
            },
        });
    }
    return sources;
}

// ── 카드(컴포넌트 v2) ───────────────────────────────────────────
const KST_MS = parse.KST_MS;
function dayText(at) {
    if (at == null) return null;
    const d = new Date(at + KST_MS);
    return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`;
}

// 출처별 봇 전용(애플리케이션) 이모지 — deploy/register-emojis.js 가 등록한 이름. 카드 오른쪽 아이콘(썸네일)에 쓴다.
const EMOJI_NAMES = { official: 'news_wilds', dc: 'news_dcinside', youtube: 'news_youtube', reframework: 'news_github' };
// 오른쪽 아이콘을 붙이는 출처: 와일즈 공식·깃허브·유튜브. 디시는 원글 사진이 카드 안에 크게 들어가서 붙이지 않는다.
const THUMB_SOURCES = new Set(['official', 'reframework', 'youtube']);
const emojiThumb = id => `https://cdn.discordapp.com/emojis/${id}.png?size=128`;
const BUTTON_LABEL = '🔗 내용 보기';
// 아이콘이 붙는 섹션에는 글 칸을 3개까지만 넣을 수 있다(디스코드 규칙). 넘치는 칸(소식 날짜·메모 줄)은 섹션 아래에 따로 둔다.
const SECTION_MAX_TEXTS = 3;

// 카드 맨 위 글 칸들은 아이콘이 붙은 카드에서 섹션(type 9) 안에 들어 있다. 이미 올라간 카드 JSON 을 고칠 때는 펼쳐서(unwrap) 고친 뒤 다시 감싼다(wrap).
function unwrapSection(components) {
    let accessory = null;
    const flat = [];
    for (const x of components ?? []) {
        if (x?.type === 9) { accessory ??= x.accessory ?? null; flat.push(...(x.components ?? [])); }
        else flat.push(x);
    }
    return { flat, accessory };
}
function wrapSection(flat, accessory) {
    if (!accessory || flat[0]?.type !== 10) return flat;
    let n = 0;
    while (n < SECTION_MAX_TEXTS && flat[n]?.type === 10) n++;
    return [{ type: 9, components: flat.slice(0, n), accessory }, ...flat.slice(n)];
}

// emojiIds: { 출처id: 이모지ID } — 아직 등록 전이면 비어 있고, 그러면 아이콘 없이 보낸다.
function buildPayload(source, entry, verdict, emojiIds = {}) {
    const kind = verdict.kind;
    const sourceLabel = verdict.sourceLabel ?? source.label;   // 디시 글이라도 공식 링크가 확인되면 공식으로 표기
    const url = verdict.url ?? entry.url;
    const rawTitle = verdict.title ?? entry.title;
    const title = rawTitle.length > 200 ? `${rawTitle.slice(0, 199)}…` : rawTitle;
    const texts = [];
    if (source.id !== 'custom') texts.push(`-# ${kind.label} · ${sourceLabel}`);
    texts.push(`### ${title}`);
    const sub = [source.id === 'official' || verdict.sourceLabel ? null : dayText(entry.at), verdict.note].filter(Boolean).join(' · ');
    if (verdict.detail) texts.push(verdict.detail.slice(0, verdict.detailMax ?? 300));
    if (sub) texts.push(`-# ${sub}`);

    const lines = texts.map(t => new TextDisplayBuilder().setContent(t));

    const iconSource = verdict.emojiSource ?? source.id;   // 디시 글이라도 공식 링크가 확인되면 공식 아이콘
    const emojiId = THUMB_SOURCES.has(iconSource) ? emojiIds[iconSource] : null;
    const container = new ContainerBuilder().setAccentColor(ACCENTS[iconSource] ?? ACCENT);
    if (emojiId) {
        const thumb = new ThumbnailBuilder().setURL(emojiThumb(emojiId)).setDescription(sourceLabel.slice(0, 100));
        container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(...lines.slice(0, SECTION_MAX_TEXTS)).setThumbnailAccessory(thumb));
        if (lines.length > SECTION_MAX_TEXTS) container.addTextDisplayComponents(...lines.slice(SECTION_MAX_TEXTS));
    } else {
        container.addTextDisplayComponents(...lines);   // 디시·관리자 소식은 오른쪽 아이콘 없이 글만. 출처는 맨 윗줄 '종류 · 출처'로 보인다
    }
    // 유튜브 영상: 영상 썸네일을 카드 안에 크게 보여 준다(디스코드 영상 임베드는 카드에서 쓸 수 없다)
    const videoId = verdict.videoCard ? /[?&]v=([\w-]{11})/.exec(entry.url)?.[1] : null;
    if (videoId) {
        container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
            new MediaGalleryItemBuilder().setURL(`https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`).setDescription(title.slice(0, 100)),
        ));
    }
    // 디시 원글 사진: 봇이 내려받아 첨부한 파일을 카드 안에 보여 준다
    const imageSrc = verdict.imageName ? `attachment://${verdict.imageName}` : verdict.imageUrl;   // imageUrl: 관리자가 직접 올리는 소식의 이미지 주소
    if (imageSrc) {
        container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(
            new MediaGalleryItemBuilder().setURL(imageSrc).setDescription(title.slice(0, 100)),
        ));
    }
    if (url) {   // 관리자 소식은 링크가 없을 수 있다(버튼 없이 올림)
        container.addActionRowComponents(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(BUTTON_LABEL).setURL(url),   // 모든 카드의 버튼 이름은 '🔗 내용 보기'로 통일
        ));
    }
    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

// 이미 올라간 카드를 지금 모양으로 바꾼다: 와일즈 공식·깃허브·유튜브 카드는 오른쪽 아이콘을 붙이고(emojiIds 가 있을 때), 그 밖의 카드는 아이콘 섹션을 글만으로 푼다.
// 띠 색도 출처별 색으로 맞춘다. components JSON 을 받아 새 JSON 을 돌려주고, 바꿀 게 없으면 null. 사진은 첨부파일이 그대로 남으므로 attachment:// 로 다시 가리킨다.
function modernizeCardJson(json, emojiIds = {}) {
    const top = Array.isArray(json) ? json : [];
    let changed = false;
    // 맨 윗줄 '-# 종류 · 출처' 의 출처 이름으로 출처를 알아본다(예전 카드는 전부 공식 주황색이었다)
    const sourceOf = label => /Update Information/.test(label) ? 'official' : /시리즈 갤러리/.test(label) ? 'dc' : /REFramework/.test(label) ? 'reframework' : /유튜브/.test(label) ? 'youtube' : null;
    const fixContainer = c => {
        if (c?.type !== 17) return c;
        const { flat, accessory } = unwrapSection(c.components);
        const head = flat.find(x => x?.type === 10 && x.content?.startsWith('-# '))?.content ?? '';
        const label = head.split(' · ').slice(1).join(' · ');
        const src = sourceOf(label);
        // 아이콘 출처: 이미 붙은 아이콘은 그대로 두고, 없으면 등록된 이모지로 붙인다. 그 밖의 출처는 아이콘을 뺀다.
        const icon = THUMB_SOURCES.has(src)
            ? (accessory?.type === 11 ? accessory : emojiIds[src] ? { type: 11, media: { url: emojiThumb(emojiIds[src]) }, description: label.slice(0, 100) } : null)
            : null;
        const comps = wrapSection(flat, icon);
        if (JSON.stringify(comps) !== JSON.stringify(c.components)) changed = true;
        const color = src ? ACCENTS[src] : null;
        if (color != null && c.accent_color !== color) changed = true;
        return { ...c, components: comps, ...(color != null ? { accent_color: color } : {}) };
    };
    const fixed = top.map(fixContainer);
    if (!changed) return null;
    const own = /^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/attachments\/\d+\/\d+\/([^?#/]+)/;
    for (const c of fixed) for (const x of c.components ?? []) {
        if (x?.type !== 12) continue;
        for (const it of x.items ?? []) {
            const m = own.exec(it.media?.url ?? '');
            if (m) it.media = { url: `attachment://${decodeURIComponent(m[1])}` };
        }
    }
    return fixed;
}

// 사진 없이 올라간 예전 디시 카드에 원글의 첫 사진을 채운다(사진 기능이 생기기 전에 올라간 카드용).
// 카드 JSON 을 받아 { components, files } 를 돌려주고, 채울 게 없으면 null. 사진이 없는 글·자동짤방 작성자·내려받기 실패도 null.
async function backfillCardImage(json) {
    const c = Array.isArray(json) ? json[0] : null;
    if (c?.type !== 17 || c.components.some(x => x?.type === 12)) return null;
    const head = c.components.find(x => x?.type === 10 && x.content?.startsWith('-# '))?.content ?? '';
    if (!/시리즈 갤러리/.test(head)) return null;
    const row = c.components.find(x => x?.type === 1);
    const url = row?.components?.find(b => b?.url)?.url ?? '';
    if (!/^https:\/\/gall\.dcinside\.com\/.*[?&]no=\d+/.test(url)) return null;
    try {
        const { image, author } = imageOf(await fetchText(url, { Referer: 'https://gall.dcinside.com/' }));
        if (!image || currentWatcher?.isNoImage(author)) return null;
        const img = await downloadImage(image.url);
        const title = (c.components.find(x => x?.type === 10 && x.content?.startsWith('### '))?.content ?? '').slice(4, 104);
        const gallery = { type: 12, items: [{ media: { url: `attachment://${img.name}` }, description: title || undefined }] };
        const at = row ? c.components.indexOf(row) : c.components.length;
        const components = [{ ...c, components: [...c.components.slice(0, at), gallery, ...c.components.slice(at)] }];
        return { components, files: [new AttachmentBuilder(img.buf, { name: img.name })] };
    } catch { return null; }
}

// ── 사진 바꾸기(관리자가 직접 고르기) ───────────────────────────────────
const DC_POST_RE = /^https:\/\/gall\.dcinside\.com\/.*[?&]no=\d+/;
// 카드(컨테이너) JSON 에서 디시 원글 주소(버튼)를 찾는다. 공식 링크 카드 등은 null.
function cardPostUrl(json) {
    const c = Array.isArray(json) ? json[0] : null;
    if (c?.type !== 17) return null;
    const url = c.components.find(x => x?.type === 1)?.components?.find(b => b?.url)?.url ?? '';
    return DC_POST_RE.test(url) ? url : null;
}
// 카드의 큰 사진 칸을 바꾼다. name 이 있으면 attachment://name 사진으로 교체, null 이면 사진을 뺀다. 원본은 건드리지 않고 새 JSON 을 돌려준다.
function setCardImage(json, name) {
    const c = json[0];
    const { flat, accessory } = unwrapSection(c.components);
    const rest = flat.filter(x => x?.type !== 12);
    if (!name) return [{ ...c, components: wrapSection(rest, accessory) }];
    const title = (rest.find(x => x?.type === 10 && x.content?.startsWith('### '))?.content ?? '').slice(4, 104);
    const gallery = { type: 12, items: [{ media: { url: `attachment://${name}` }, description: title || undefined }] };
    const row = rest.find(x => x?.type === 1);
    const at = row ? rest.indexOf(row) : rest.length;
    return [{ ...c, components: wrapSection([...rest.slice(0, at), gallery, ...rest.slice(at)], accessory) }];
}
// 카드의 제목·내용·링크를 읽는다(편집 창에 미리 채워 넣는 값). 내용 = 맨 윗줄(-#)·제목(###)이 아닌 첫 글 칸, 소식 날짜·메모 줄(-#)은 그대로 둔다.
function getCardFields(json) {
    const c = Array.isArray(json) ? json[0] : null;
    if (c?.type !== 17) return null;
    const { flat } = unwrapSection(c.components);   // 아이콘이 붙은 카드는 글 칸이 섹션 안에 있다
    const texts = flat.filter(x => x?.type === 10);
    const link = flat.find(x => x?.type === 1)?.components?.find(b => b?.url);
    return {
        title: (texts.find(x => x.content?.startsWith('### '))?.content ?? '').slice(4),
        body: texts.find(x => !x.content?.startsWith('-# ') && !x.content?.startsWith('### '))?.content ?? '',
        url: link?.url ?? '',
    };
}
// 카드의 제목·내용·링크를 바꾼 새 JSON. 값이 undefined 면 그대로 두고, 내용이 빈 문자열이면 내용 칸을 뺀다. 링크는 비우면 그대로(버튼 유지).
function setCardText(json, { title, body, url } = {}) {
    const c = json[0];
    const { flat, accessory } = unwrapSection(c.components);   // 아이콘이 붙은 카드는 펼쳐서 고친 뒤 다시 감싼다
    const comps = flat.map(x => ({ ...x }));
    const header = comps[0];
    const legacyManual = header?.type === 10 && /^-# .+ · 길드봇$/.test(header.content);
    if (legacyManual) comps.shift();
    const titleRow = comps.find(x => x.type === 10 && x.content?.startsWith('### '));
    const editedTitle = typeof title === 'string' ? title.trim() : '';
    if (titleRow && (editedTitle || legacyManual)) {
        const nextTitle = editedTitle || titleRow.content.slice(4);
        titleRow.content = `### ${(legacyManual ? stripGallerySuffix(nextTitle) : nextTitle).slice(0, 200)}`;
    }
    if (typeof body === 'string') {
        const i = comps.findIndex(x => x.type === 10 && !x.content?.startsWith('-# ') && !x.content?.startsWith('### '));
        const text = body.trim().slice(0, 3000);
        if (i >= 0) { if (text) comps[i].content = text; else comps.splice(i, 1); }
        else if (text) { const t = comps.findIndex(x => x.type === 10 && x.content?.startsWith('### ')); comps.splice(t + 1, 0, { type: 10, content: text }); }
    }
    if (typeof url === 'string' && /^https?:\/\/\S+$/.test(url.trim())) {
        const link = url.trim();
        const row = comps.find(x => x.type === 1);
        if (row) row.components = row.components.map(b => b.url ? { ...b, url: link } : b);
        else comps.push({ type: 1, components: [{ type: 2, style: 5, label: BUTTON_LABEL, url: link }] });
    }
    return [{ ...c, components: wrapSection(comps, accessory) }];
}
// 디시 원글의 작성자와 본문 사진 후보(최대 max개). 사진은 Referer 가 있어야 받아지므로 봇이 내려받아 보여 준다.
async function fetchPostImages(url, max = 6) {
    const { author, images } = parse.dcPostInfo(await fetchText(url, { Referer: 'https://gall.dcinside.com/' }));
    return { author, images: images.slice(0, max) };
}

// ── 감시 ───────────────────────────────────────────────────────
// deps: sources, store({ data, save() }), send(source, entry, verdict), now(), logFail(source, err), logInfo(msg) — 테스트에서 바꿔 끼운다.
function createWatcher({ sources, store, send, update, now = Date.now, logFail = () => {}, logInfo = () => {} }) {
    const state = store.data;
    state.recent ??= [];
    state.cards ??= {};      // 버전별로 먼저 나간 카드(메시지 id) — 나중에 스팀 상세로 고치기 위해
    state.versions ??= [];   // 이미 알린 패치 버전(디시에서 같은 버전을 여러 사람이 올려도 한 번만 알리기 위해)
    // 점검용 기록(/관리 패널에 표시): 출처별 마지막 성공/실패 시각·연속 실패 횟수, 날짜별 올린 소식 수
    state.stats ??= { sources: {}, days: {} };
    state.posted ??= [];     // 최근에 올린 소식(메시지 id·제목) — /관리에서 잘못 올라온 소식을 골라 지우는 데 쓴다
    // 예전 코드는 공식 점검 안내도 패치 버전(1.043)으로 기록해서, 같은 버전의 패치노트가 '이미 알린 버전'으로 빠졌다.
    // 그렇게 남은 기록(올린 소식 목록에서 공식 출처·제목에 '점검'인 카드)을 점검 전용 이름으로 옮긴다. 한 번 옮기면 다시 걸리지 않는다.
    for (const [v, rec] of Object.entries(state.cards)) {
        if (v.startsWith(MAINT_VERSION_PREFIX) || !rec?.id) continue;
        const post = state.posted.find(p => p.id === rec.id);
        if (!post || post.manual || post.label !== 'Update Information' || !/점검|Maintenance/i.test(post.title)) continue;
        state.cards[MAINT_VERSION_PREFIX + v] = rec;
        delete state.cards[v];
        state.versions = state.versions.map(x => (x === `o:${v}` ? `o:${MAINT_VERSION_PREFIX}${v}` : x));
        logInfo(`공식 점검 안내 기록을 패치 버전과 분리함 — ${post.title}`);
        store.save();
    }
    const dayKey =() => new Date(now() + 9 * 3600_000).toISOString().slice(0, 10); // 한국 날짜
    const runtime = new Map(sources.map((s, i) => [s.id, { nextAt: now() + i * STAGGER_MS, fails: 0 }]));

    // 다른 출처가 최근 2주 안에 올린 카드와 제목이 많이 겹치면 같은 소식으로 본다.
    // 같은 출처끼리는 비교하지 않는다(연속된 무기 소개 영상·연속된 패치 버전을 같은 소식으로 오인하지 않도록).
    // sameSource: 같은 출처끼리도 비교한다. 버전 번호가 없는 디시 글(같은 점검 예고를 여러 사람이 올리는 경우)에만 쓴다.
    // 제목에 버전 번호가 있으면 숫자만 다른 제목(Ver.1.042.00.01 / .02)을 같은 소식으로 오인하므로 버전 규칙으로만 판별한다.
    function isDuplicate(source, entry, sameSource = false) {
        const tokens = parse.tokenize(entry.title);
        const hasVer = parse.versionsOf(entry.title).length > 0;
        const t = now();
        return state.recent.some(r => (r.src !== source.id || (sameSource && !hasVer && !r.hasVer)) && t - r.at < RECENT_WINDOW_MS && parse.similarTitles(tokens, r.tokens));
    }
    function rememberSent(source, entry) {
        state.recent.push({ at: now(), src: source.id, hasVer: parse.versionsOf(entry.title).length > 0, tokens: parse.tokenize(entry.title) });
        state.recent = state.recent.slice(-RECENT_KEEP);
    }
    // 같은 업데이트인지: 버전이 정확히 같거나, 한쪽이 다른 쪽의 앞부분(1.042 와 1.042.00.05)이고 36시간 안이면 같은 업데이트로 본다.
    const FAMILY_WINDOW_MS = 36 * 60 * 60_000;
    function findCard(versions) {
        for (const v of versions) if (state.cards[v]) return state.cards[v];
        const t = now();
        for (const v of versions) {
            for (const [k, rec] of Object.entries(state.cards)) {
                if (t - (rec.at ?? 0) <= FAMILY_WINDOW_MS && (k.startsWith(`${v}.`) || v.startsWith(`${k}.`))) return rec;
            }
        }
        return null;
    }
    // 이미 알린 버전인가(공식 등급은 공식으로 알린 것만, 제보 등급은 제보든 공식이든 알렸으면)
    function knownVersion(v, official) {
        if (state.versions.includes(`o:${v}`) || (!official && state.versions.includes(`f:${v}`))) return true;
        const rec = findCard([v]);
        return !!rec && (rec.tier === 'official' || !official);
    }
    // 글 하나의 분류(decide)가 계속 실패하면(예: 지워진 글의 본문 요청이 404) 뒤의 새 글까지 막히므로 3번 실패하면 포기하고 넘어간다.
    const decideFails = new Map();
    const deferLogged = new Set();
    const MAX_DECIDE_FAILS = 3;

    // 출처 하나를 한 번 확인한다. 올린 개수를 돌려준다(처음 기억만 한 경우 0).
    async function checkSource(source) {
        const entries = await source.load();
        if (!entries.length) throw new EmptyListError('목록이 비어 있음(사이트 구조가 바뀌었을 수 있음)');
        const st = state[source.id] ??= { seeded: false, seen: [] };
        if (!st.seeded) {
            // 처음 확인: 보통은 지금 있는 글을 모두 '본 글'로 기억만 한다. seedAnnounceMs 가 있는 출처는 그 시간 안에 올라온 글을 남겨 두어 아래 규칙으로 판단한다.
            const keep = e => source.seedAnnounceMs && e.at != null && now() - e.at < source.seedAnnounceMs;
            st.seen = entries.filter(e => !keep(e)).map(e => e.key).slice(-MAX_SEEN);
            st.seeded = true;
            store.save();
            if (!entries.some(keep)) return 0;
        }
        const seen = new Set(st.seen);
        const fresh = entries.filter(e => !seen.has(e.key)).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
        if (!fresh.length) return 0;
        const mark = e => { seen.add(e.key); st.seen = [...seen].slice(-MAX_SEEN); store.save(); };
        if (fresh.length > source.maxFresh) {
            fresh.forEach(mark);
            logInfo(`${source.label}: 새 글이 한꺼번에 ${fresh.length}개 보여 구조 변경으로 판단, 올리지 않고 기억만 함`);
            return 0;
        }
        let sent = 0;
        for (const e of fresh) {
            // 올라온 지 너무 오래된 글이 뒤늦게 목록에 나타난 경우(다른 말머리에서 옮겨 온 글 등)는 올리지 않는다
            if (source.maxAgeMs && e.at != null && now() - e.at > source.maxAgeMs) {
                logInfo(`${source.label}: 오래된 글이라 건너뜀 — ${e.title}`);
                mark(e);
                continue;
            }
            let verdict;
            try {
                verdict = await source.decide(e);
            } catch (err) {
                const n = (decideFails.get(e.key) ?? 0) + 1;
                decideFails.set(e.key, n);
                if (n < MAX_DECIDE_FAILS) throw err; // 다음 확인 때 다시 시도
                logInfo(`${source.label}: 분류가 ${n}번 실패해 건너뜀 — ${e.title} (${err.message})`);
                mark(e);
                continue;
            }
            if (verdict.defer) {
                // 한글 번역이 아직 없는 공지: '본 것'으로 기록하지 않고 다음 확인 때 다시 본다(오래되면 위의 나이 검사에서 포기)
                if (!deferLogged.has(e.key)) { deferLogged.add(e.key); logInfo(`${source.label}: 한글판을 기다리는 중 — ${e.title}`); }
                continue;
            }
            // 스팀 한국어 공지가 이미 디시 기반으로 알린 버전이면, 새 메시지를 보내지 않고 먼저 나간 카드를 상세 내용으로 고친다(같은 정보가 두 번 나가지 않게)
            let forceSend = false;
            let holdForKo = false;   // 영문뿐이라 나간 공지는 한글판이 올라올 때까지 '본 것'으로 닫지 않는다
            if (verdict.include && verdict.englishOnly && verdict.versions?.length) {
                // 같은 업데이트의 카드가 이미 있으면(디시 기반이든 영문 카드든) 영문 내용으로 덮지 않고 한글판을 기다린다
                const waiting = findCard(verdict.versions);
                if (waiting) {
                    if (waiting.merged) mark(e);   // 이미 한글 상세로 갱신됐으면 이 공지는 끝
                    continue;
                }
            }
            if (verdict.include && verdict.merge && verdict.versions?.length) {
                const rec = findCard(verdict.versions);
                if (rec?.merged) {
                    logInfo(`${source.label}: ${rec.manual ? '관리자가 직접 올린 버전이라' : '이미 상세로 갱신한 버전이라'} 건너뜀 — ${e.title}`);
                    mark(e);
                    continue;
                }
                if (rec?.id && update && (verdict.mergeFrom !== 'fan' || rec.tier === 'fan')) {
                    try {
                        await update(source, e, verdict, rec);
                        if (verdict.mergeFrom === 'fan') { rec.tier = 'official'; rec.url = verdict.url ?? rec.url; }   // 제보 카드가 공식 카드로 바뀜(스팀 상세는 이후에 한 번 더 반영 가능)
                        else rec.merged = true;                                                                        // 스팀 상세 반영 완료
                        // 카드를 고친 경우에도 '공식으로 알린 버전'으로 기록한다(이후 같은 버전의 디시 글이 새 메시지로 나가지 않게)
                        state.versions = [...new Set([...state.versions, ...verdict.versions.map(v => `o:${v}`)])].slice(-60);
                        store.save();
                        logInfo(`${source.label}: 먼저 나간 카드를 ${verdict.mergeFrom === 'fan' ? '공식 카드로' : '상세 내용으로'} 갱신 — ${e.title}`);
                        mark(e);
                        sent++;
                        continue;
                    } catch (err) {
                        forceSend = true; // 먼저 나간 메시지가 지워졌거나 고칠 수 없으면 새 카드로 알린다
                        logInfo(`${source.label}: 카드 갱신 실패, 새 카드로 알림 — ${e.title} (${err.message})`);
                    }
                }
            }
            // 같은 버전은 한 번만 알린다. 단, 사진뿐인 제보(fan)가 먼저 나갔어도 뒤에 공식 링크(official)가 확인되면 그건 다시 알린다.
            const official = verdict.versionTier === 'official';
            const linkKey = verdict.include ? newsLinkKey(verdict.url ?? e.url) : null;
            if (linkKey && state.posted.some(post => post.manual && newsLinkKey(post.url) === linkKey)) {
                logInfo(`${source.label}: 관리자가 이미 올린 링크라 건너뜀 — ${e.title}`);
            } else if (!forceSend && verdict.include && verdict.versions?.length && verdict.versions.every(v => knownVersion(v, official))) {
                logInfo(`${source.label}: 이미 알린 버전이라 건너뜀 — ${e.title}`);
            } else if (verdict.include && !source.noDedup && isDuplicate(source, e, (source.id === 'dc' || source.id === 'dcbest') && !verdict.versions?.length)) {
                logInfo(`${source.label}: 다른 출처가 이미 올린 소식과 겹쳐 건너뜀 — ${e.title}`);
            } else if (verdict.include) {
                // 자동짤방 거르기: 제외 목록의 작성자거나, 같은 작성자가 같은 사진을 전에도 썼으면 사진을 붙이지 않는다
                state.dcImages ??= {};
                const imgId = verdict.image ? `${verdict.author ?? '?'}|${verdict.image.key}` : null;
                if (verdict.image && ((state.noImage ?? []).includes(verdict.author) || state.dcImages[imgId])) {
                    logInfo(`${source.label}: 반복되는 사진(자동짤방 추정)이라 사진 없이 올림 — ${e.title}`);
                    delete verdict.image;
                }
                const messageId = await send(source, e, verdict);
                if (messageId) state.posted = [...state.posted, { id: messageId, title: String(verdict.title ?? e.title).slice(0, 80), label: source.label, url: verdict.url ?? e.url, at: now() }].slice(-25);
                if (imgId) {
                    state.dcImages[imgId] = now();
                    for (const k of Object.keys(state.dcImages).slice(0, Math.max(0, Object.keys(state.dcImages).length - 300))) delete state.dcImages[k];
                } // 실패하면 던져서 이 글은 '알림 완료'로 기록되지 않는다
                if (!source.noDedup) rememberSent(source, e);
                if (verdict.versions?.length) { state.versions = [...new Set([...state.versions, ...verdict.versions.map(v => `${official ? 'o' : 'f'}:${v}`)])].slice(-60); }
                for (const v of verdict.versions ?? []) state.cards[v] = { at: now(), id: messageId ?? null, url: verdict.url ?? null, tier: official ? 'official' : 'fan', merged: verdict.mergeFrom !== 'fan' && !!verdict.merge && !verdict.englishOnly, img: verdict.imageName ?? null };   // 영문뿐이라 나간 카드는 한글판이 올라오면 한 번 갱신한다
                const cardKeys = Object.keys(state.cards);
                for (const k of cardKeys.slice(0, Math.max(0, cardKeys.length - 30))) delete state.cards[k];
                if (verdict.englishOnly) holdForKo = true;
                sent++;
            }
            if (!holdForKo) mark(e);
        }
        return sent;
    }

    let running = false;
    async function tick() {
        if (running) return;
        running = true;
        try {
            for (const source of sources) {
                const rt = runtime.get(source.id);
                if (now() < rt.nextAt) continue;
                const ss = state.stats.sources[source.id] ??= {};
                try {
                    const n = await checkSource(source);
                    rt.fails = 0;
                    ss.okAt = now(); ss.fails = 0;
                    if (n) {
                        const d = dayKey();
                        state.stats.days[d] = (state.stats.days[d] ?? 0) + n;
                        for (const k of Object.keys(state.stats.days).sort().slice(0, -7)) delete state.stats.days[k];
                    }
                } catch (err) {
                    rt.fails++; logFail(source, err);
                    ss.failAt = now(); ss.fails = rt.fails; ss.error = String(err.message).slice(0, 80);
                }
                store.save();
                rt.nextAt = now() + (rt.fails ? source.pollMs * Math.min(MAX_BACKOFF, 2 ** (rt.fails - 1)) : source.pollMs);
            }
        } finally {
            running = false;
        }
    }
    // /관리 패널용 요약
    function status() {
        return {
            today: state.stats.days[dayKey()] ?? 0,
            sources: sources.map(src => ({ id: src.id, label: src.statusLabel ?? src.label, ...state.stats.sources[src.id] })),
        };
    }
    // 잘못 올라온 소식 정리용: 최근 목록과, 지운 뒤 기록에서 빼기
    const posts = () => [...state.posted].reverse();
    function forget(id) {
        state.posted = state.posted.filter(p => p.id !== id);
        for (const [k, rec] of Object.entries(state.cards)) if (rec.id === id) delete state.cards[k];
        store.save();
    }
    // 관리자가 /관리에서 직접 올린 소식도 같은 기록(삭제 목록·오늘 올린 수)에 남긴다
    function recordPost(id, title, label, url) {
        state.posted = [...state.posted, { id, title: String(title).slice(0, 80), label, url, manual: true, at: now() }].slice(-25);
        // 공식 업데이트 페이지 링크로 직접 올렸으면 그 버전을 '상세까지 알린 공식 카드'로 기록한다.
        // 그래야 뒤에 올라오는 같은 버전의 스팀 패치노트·디시 제보가 카드를 또 내지 않고, 관리자가 쓴 카드를 스팀 내용으로 덮어쓰지도 않는다.
        // 이 카드를 지우면(forget) 기록도 빠져서 스팀 패치노트가 자동으로 올라간다.
        const ver = parse.officialUpdateVersion(url);
        if (ver) state.cards[ver] = { at: now(), id, url, tier: 'official', merged: true, img: null, manual: true };
        const d = dayKey();
        state.stats.days[d] = (state.stats.days[d] ?? 0) + 1;
        store.save();
    }
    return { checkSource, tick, status, posts, forget, recordPost, isNoImage: a => (state.noImage ?? []).includes(a), blockImageAuthor: a => { if (a && !(state.noImage ??= []).includes(a)) { state.noImage.push(a); store.save(); } } };
}

// 같은 오류가 계속 나도 로그를 도배하지 않게 출처별로 1시간에 한 번만 남긴다.
let timer = null;
let currentWatcher = null;
const getNewsStatus = () => currentWatcher?.status() ?? null;
const getNewsPosts = () => currentWatcher?.posts() ?? [];
const forgetNewsPost = id => currentWatcher?.forget(id);

// 공식 업데이트 상세 페이지를 읽어 나눈 결과. 못 읽으면 null(카드는 배포일·요약 없이도 올릴 수 있다).
function readOfficialPage(version, get = fetchOfficial) {
    return Promise.resolve().then(() => get(officialPageUrl(version))).then(parse.parseOfficialUpdate).catch(() => null);
}
// 공식 업데이트 페이지로 연결된 카드인데 공식 카드 모양(맨 윗줄 '종류 · Update Information')이 아니면 — 관리자가 링크만 넣어 올린 예전 카드 —
// 공식 페이지를 읽어 공식 카드로 다시 만든다. 관리자가 쓴 제목·내용·사진은 그대로 둔다. 바꿀 게 없거나 공식 페이지를 못 읽으면 null(다음 기회에 다시).
async function upgradeOfficialCard(json, emojiIds = {}, get = fetchOfficial) {
    const c = Array.isArray(json) ? json[0] : null;
    if (c?.type !== 17) return null;
    const fields = getCardFields(json);
    const version = parse.officialUpdateVersion(fields?.url);
    if (!version) return null;
    const { flat } = unwrapSection(c.components);
    const head = flat[0]?.type === 10 ? flat[0].content ?? '' : '';
    if (head.startsWith('-# ') && head.endsWith(` · ${OFFICIAL_LABEL}`)) return null;
    const page = await readOfficialPage(version, get);
    if (!page) return null;
    const verdict = officialUpdateVerdict(version, fields.url, { page });
    if (fields.title) verdict.title = fields.title;
    if (fields.body) Object.assign(verdict, { detail: fields.body, detailMax: 1500 });
    const media = flat.find(x => x?.type === 12)?.items?.[0]?.media?.url;
    const own = /^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/attachments\/\d+\/\d+\/([^?#/]+)/.exec(media ?? '');
    if (own) verdict.imageName = decodeURIComponent(own[1]);   // 봇이 첨부한 사진은 첨부파일을 그대로 가리킨다
    else if (media) verdict.imageUrl = media;
    return buildPayload(OFFICIAL_SITE, { url: fields.url, title: verdict.title, at: null }, verdict, emojiIds).components.map(x => x.toJSON());
}
// 관리자가 넣은 유튜브 링크(영상·게시물)는 자동 감지한 유튜브 카드와 같은 모양으로 올린다:
// 맨 윗줄 '새 영상|새 소식 · <채널> 유튜브', 빨간 띠, 오른쪽 유튜브 아이콘. 영상은 큰 영상 썸네일, 게시물은 게시물 사진.
const YOUTUBE_KINDS = { video: { id: 'video', label: '새 영상' }, post: { id: 'post', label: '새 소식' } };
const youtubeSource = channel => ({ id: 'youtube', label: channel ? `${channel} 유튜브` : '유튜브' });
const YOUTUBE_HEAD_RE = /^-# .+ · .*유튜브$/;   // 이미 유튜브 카드 모양인 맨 윗줄
const YOUTUBE_IMAGE_RE = /^https:\/\/(?:yt3\.ggpht\.com|yt3\.googleusercontent\.com|i\d?\.ytimg\.com)\//;   // 링크에서 자동으로 가져온 사진

// 유튜브 링크를 관리자 소식 모양(맨 윗줄 없이 제목부터)으로 올렸던 카드를 유튜브 카드 모양으로 다시 만든다. 채널 이름은 링크에서 다시 읽는다.
// 관리자가 쓴 제목·내용·사진은 그대로 두고, 링크에서 가져온 사진은 바꾼다(게시물: 원본 비율 사진, 영상: 영상 카드의 큰 썸네일).
// at: 카드를 올린 시각(날짜 줄). 바꿀 게 없거나 채널 이름을 못 읽으면 null(다음 기회에 다시).
async function upgradeYoutubeCard(json, emojiIds = {}, { at = null, resolve = resolveNewsLink } = {}) {
    const c = Array.isArray(json) ? json[0] : null;
    if (c?.type !== 17) return null;
    const fields = getCardFields(json);
    const key = newsLinkKey(fields?.url ?? '');
    const kind = key?.startsWith('https://www.youtube.com/watch?v=') ? 'video' : key?.startsWith('https://www.youtube.com/post/') ? 'post' : null;
    if (!kind) return null;
    const { flat } = unwrapSection(c.components);
    const head = flat[0]?.type === 10 ? flat[0].content ?? '' : '';
    if (YOUTUBE_HEAD_RE.test(head)) return null;
    const meta = await resolve(key).catch(() => null);
    if (!meta?.channel) return null;
    const verdict = { kind: YOUTUBE_KINDS[kind], videoCard: kind === 'video', url: key };
    if (fields.body) Object.assign(verdict, { detail: fields.body, detailMax: 1500 });
    const media = flat.find(x => x?.type === 12)?.items?.[0]?.media?.url;
    const own = /^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/attachments\/\d+\/\d+\/([^?#/]+)/.exec(media ?? '');
    if (own) verdict.imageName = decodeURIComponent(own[1]);   // 봇이 첨부한 사진은 첨부파일을 그대로 가리킨다
    else if (media && !YOUTUBE_IMAGE_RE.test(media)) verdict.imageUrl = media;
    else if (kind === 'post' && meta.imageUrl) verdict.imageUrl = meta.imageUrl;
    const title = fields.title || meta.title || '';
    return buildPayload(youtubeSource(meta.channel), { url: key, title, at }, verdict, emojiIds).components.map(x => x.toJSON());
}

// 켤 때 한 번: 소식 채널 최근 카드 중 링크만 넣어 올린 예전 공식·유튜브 카드를 공식·유튜브 카드로 고치고,
// 오른쪽 아이콘이 없는 유튜브 카드에는 아이콘을 붙인다(이미 지금 모양인 카드는 건드리지 않는다).
async function upgradeLinkCards(client, emojiIds) {
    const channel = await client.channels.fetch(NEWS_CHANNEL_ID);
    if (!channel?.isTextBased()) return 0;
    const messages = await channel.messages.fetch({ limit: 50 });
    let fixed = 0;
    for (const m of messages.values()) {
        if (m.author.id !== client.user.id) continue;
        const json = m.components.map(x => (x.toJSON ? x.toJSON() : x));
        const upgraded = await upgradeOfficialCard(json, emojiIds) ?? await upgradeYoutubeCard(json, emojiIds, { at: m.createdTimestamp });
        const base = upgraded ?? json;
        const { flat } = unwrapSection(base[0]?.components);
        const next = (YOUTUBE_HEAD_RE.test(flat[0]?.content ?? '') ? modernizeCardJson(base, emojiIds) : null) ?? upgraded;
        if (!next) continue;
        await m.edit({ components: next, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
        fixed++;
        console.log(`[소식] 링크 카드를 지금 모양으로 고침 — ${m.id}`);
    }
    return fixed;
}

// 관리자가 직접 쓴 소식을 소식 채널에 올린다. fields: { title, body?, url?, imageUrl?, label? } — 잘못된 입력은 Error 로 알려 준다.
let customNewsQueue = Promise.resolve();
function sendCustomNews(client, fields) {
    const pending = customNewsQueue.then(() => postCustomNews(client, fields));
    customNewsQueue = pending.catch(() => {});
    return pending;
}

async function postCustomNews(client, fields) {
    const httpUrl = v => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
    const inputUrl = fields.url?.trim();
    const key = inputUrl && newsLinkKey(inputUrl);
    if (inputUrl && !key) throw new Error('http:// 또는 https://로 시작하는 올바른 링크를 입력해 주세요.');
    const channel = await client.channels.fetch(NEWS_CHANNEL_ID);
    if (!channel?.isTextBased()) throw new Error(`소식 채널을 찾을 수 없음(${NEWS_CHANNEL_ID})`);
    if (key) {
        const matchesLink = message => message.author.id === client.user.id
            && newsLinkKey(getCardFields(message.components.map(component => component.toJSON()))?.url) === key;
        const stored = getNewsPosts().find(post => newsLinkKey(post.url) === key);
        const recent = await channel.messages.fetch({ limit: 100 });
        const existing = recent.find(matchesLink);
        if (existing) return { message: existing, duplicate: true };
        if (stored && !recent.has(stored.id)) {
            const message = await channel.messages.fetch(stored.id).catch(error => {
                if (error.code !== 10008) throw error;
                return null;
            });
            if (message && matchesLink(message)) {
                return { message, duplicate: true };
            }
        }
    }
    const metadata = key ? await resolveNewsLink(inputUrl) : {};
    const url = metadata.url;
    // 공식 업데이트 페이지 링크면 자동 알림과 같은 공식 카드로 올린다(공식 페이지에서 배포일·주요 내용을 읽는다). 관리자가 쓴 제목·내용이 있으면 그걸 쓴다.
    const officialVersion = parse.officialUpdateVersion(url);
    const official = officialVersion ? officialUpdateVerdict(officialVersion, url, { page: await readOfficialPage(officialVersion) }) : null;
    const title = String(fields.title ?? '').trim() || official?.title || metadata.title;
    if (!title) throw new Error(key ? '링크에서 제목을 가져오지 못했어요. 같은 링크와 제목을 입력해서 다시 제출해 주세요.' : '링크나 제목을 입력해 주세요.');
    const youtube = official ? null : metadata.youtube;   // 'video' | 'post' — 유튜브 링크는 자동 감지한 유튜브 카드와 같은 모양으로
    const ytSource = youtube ? youtubeSource(metadata.channel) : null;
    const manualImage = fields.imageUrl?.trim();
    // 영상은 카드 안에 큰 영상 썸네일이 들어가서 링크의 작은 썸네일은 쓰지 않는다
    const imageUrl = manualImage ? httpUrl(manualImage) : official || youtube === 'video' ? undefined : metadata.imageUrl;
    if (manualImage && !imageUrl) throw new Error('이미지 주소는 http:// 또는 https:// 로 시작하는 주소여야 해요.');
    const typedLabel = String(fields.label ?? '').trim().slice(0, 20);
    const label = official ? OFFICIAL_LABEL : ytSource ? ytSource.label : typedLabel || metadata.label || '관리자 소식';
    const body = String(fields.body ?? '').trim() || undefined;
    const verdict = official
        ? { ...official, title, ...(body ? { detail: body, detailMax: 1500 } : {}) }
        : youtube
            ? { kind: { ...YOUTUBE_KINDS[youtube], ...(typedLabel ? { label: typedLabel } : {}) }, videoCard: youtube === 'video', detail: body, detailMax: 1500, url }
            : { kind: { id: 'custom', label }, detail: body, detailMax: 1500, url: url ?? undefined };
    let files;
    if (imageUrl) {
        // 디시 사진은 직접 불러오기가 막혀 있어 봇이 내려받아 첨부하고, 그 밖의 주소는 그대로 쓴다
        if (manualImage && /(^|\.)dcinside\.(co\.kr|com)$/i.test(new URL(imageUrl).hostname)) {
            const img = await downloadImage(imageUrl);
            files = [new AttachmentBuilder(img.buf, { name: img.name })];
            verdict.imageName = img.name;
        } else verdict.imageUrl = imageUrl;
    }
    const payload = official || ytSource
        ? buildPayload(official ? OFFICIAL_SITE : ytSource, { url, title, at: Date.now() }, verdict, await fetchEmojiIds(client))
        : buildPayload({ id: 'custom', label: '길드봇' }, { url: url ?? '', title, at: Date.now() }, verdict, {});
    if (files) payload.files = files;
    const message = await channel.send(payload);
    currentWatcher?.recordPost(message.id, title, label, url);
    console.log(`[소식] 관리자 소식 — ${title}`);
    return { message, duplicate: false };
}
function blockImageAuthor(author) { currentWatcher?.blockImageAuthor(author); }
function startNewsWatcher(client, store, isPaused = () => false) {
    if (timer) return;
    const sources = buildSources();
    if (!process.env.YOUTUBE_API_KEY) console.log('[소식] YOUTUBE_API_KEY 가 없어 유튜브 감지는 꺼져 있습니다.');
    const lastLog = new Map();
    // 봇의 애플리케이션 이모지를 이름으로 찾아 출처별 ID 표를 만든다. 아직 없으면 10분 뒤 보낼 때 다시 찾아본다(실패해도 알림은 나간다).
    let emojiIds = {};
    let emojiTriedAt = 0;
    const refreshEmojis = async () => {
        emojiTriedAt = Date.now();
        try {
            const list = await client.application.emojis.fetch();
            const byName = new Map([...list.values()].map(e => [e.name, e.id]));
            emojiIds = Object.fromEntries(Object.entries(EMOJI_NAMES).filter(([, name]) => byName.has(name)).map(([src, name]) => [src, byName.get(name)]));
        } catch (err) {
            console.error('[소식] 봇 이모지 조회 실패(기본 모양으로 올림):', err.message);
        }
    };
    refreshEmojis()
        .then(() => upgradeLinkCards(client, emojiIds))
        .catch(err => console.error('[소식] 링크 카드 고치기 실패:', err.message));
    const send = async (source, entry, verdict) => {
        if (Object.keys(emojiIds).length < Object.keys(EMOJI_NAMES).length && Date.now() - emojiTriedAt > 10 * 60_000) await refreshEmojis();
        const channel = await client.channels.fetch(NEWS_CHANNEL_ID);
        if (!channel?.isTextBased()) throw new Error(`소식 채널을 찾을 수 없음(${NEWS_CHANNEL_ID})`);
        let files;
        if (verdict.image) {
            try {
                const img = await downloadImage(verdict.image.url);
                files = [new AttachmentBuilder(img.buf, { name: img.name })];
                verdict.imageName = img.name;
            } catch (err) { console.error(`[소식] 사진을 받지 못해 사진 없이 올림: ${err.message}`); }
        }
        const payload = buildPayload(source, entry, verdict, emojiIds);
        if (files) payload.files = files;
        const message = await channel.send(payload);
        console.log(`[소식] ${source.label} — ${entry.title}`);
        return message.id;
    };
    // 먼저 나간 카드를 스팀 상세 내용으로 고친다(버튼 주소는 먼저 나간 카드의 공식 링크가 있으면 그대로 유지)
    const update = async (source, entry, verdict, rec) => {
        const channel = await client.channels.fetch(NEWS_CHANNEL_ID);
        if (!channel?.isTextBased()) throw new Error(`소식 채널을 찾을 수 없음(${NEWS_CHANNEL_ID})`);
        const message = await channel.messages.fetch(rec.id);
        await message.edit(buildPayload(source, entry, { ...verdict, url: rec.url ?? verdict.url, imageName: rec.img ?? undefined }, emojiIds));
        console.log(`[소식] ${source.label} — 카드 갱신: ${entry.title}`);
    };
    const watcher = createWatcher({
        sources, store, send, update,
        logFail: (source, err) => {
            const t = Date.now();
            if (t - (lastLog.get(source.id) ?? 0) < 60 * 60_000) return;
            lastLog.set(source.id, t);
            console.error(`[소식] ${source.label} 확인 실패:`, err.message);
        },
        logInfo: msg => console.log(`[소식] ${msg}`),
    });
    currentWatcher = watcher;
    // 일시정지 중에는 확인도 알림도 하지 않는다(재개하면 그때부터 다시 확인)
    const run = () => { if (!isPaused()) watcher.tick().catch(e => console.error('[소식] 확인 오류:', e)); };
    timer = setInterval(run, TICK_MS);
    timer.unref?.();
    run();
}

// ── 테스트용 미리보기(임시) ─────────────────────────────────────────────────────
// 테스트 서버에서만 쓴다. 각 출처의 최근 소식 중 알림 대상인 것을 골라 실제와 같은 카드로 테스트 채널에 올린다.
// 운영 기록(알린 글·버전·카드)은 읽지도 쓰지도 않으므로 몇 번을 돌려도 실제 알림에 영향이 없다.
const NEWS_TEST_GUILD_ID = '1282694117255548960';
const NEWS_TEST_CHANNEL_ID = '1282694117255548963';

// 출처별로 가장 최근 소식 중 알림 대상(include)인 것을 최대 perSource개씩 모은다. 읽기에 실패한 출처는 error 로 남긴다.
async function collectRecent(sources, perSource = 3) {
    const items = [];
    for (const source of sources) {
        let entries;
        try { entries = await source.load(); } catch (err) { items.push({ source, error: err.message }); continue; }
        let n = 0;
        for (const entry of [...entries].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))) {
            if (n >= perSource) break;
            let verdict;
            try { verdict = await source.decide(entry); } catch { continue; }
            if (verdict?.include) { items.push({ source, entry, verdict }); n++; }
        }
    }
    return items;
}

// post(payload): 메시지 하나를 올리는 함수. 시간순(오래된 것 먼저)으로 올려 가장 최근 소식이 맨 아래에 오게 한다.
async function previewRecent({ sources, post, emojiIds = {}, perSource = 3 }) {
    const items = await collectRecent(sources, perSource);
    const cards = items.filter(i => i.entry).sort((a, b) => (a.entry.at ?? 0) - (b.entry.at ?? 0));
    const errors = items.filter(i => i.error);
    await post({ content: `-# 테스트 미리보기 · 출처별 최근 소식 ${cards.length}개 (실제 알림과 같은 모양, 운영 기록과 무관)`, allowedMentions: { parse: [] } });
    for (const { source, entry, verdict } of cards) await post(buildPayload(source, entry, verdict, emojiIds));
    return { posted: cards.length, errors: errors.map(e => `${e.source.label}: ${e.error}`), perSource: Object.fromEntries(sources.map(s => [s.id, cards.filter(c => c.source.id === s.id).length])) };
}

// 봇의 애플리케이션 이모지를 이름으로 찾아 { 출처id: 이모지ID } 표를 만든다(없으면 빈 표 → 기본 모양)
async function fetchEmojiIds(client) {
    try {
        const list = await client.application.emojis.fetch();
        const byName = new Map([...list.values()].map(e => [e.name, e.id]));
        return Object.fromEntries(Object.entries(EMOJI_NAMES).filter(([, name]) => byName.has(name)).map(([src, name]) => [src, byName.get(name)]));
    } catch { return {}; }
}

// 모든 카드 종류의 샘플. 실제 판정(decide)을 그대로 통과시켜 만들므로 실제 알림과 같은 모양이 나온다.
// sources 에는 유튜브를 포함한 buildSources({ YOUTUBE_API_KEY: 'sample' }) 결과를 넘긴다(샘플은 네트워크를 쓰지 않음).
async function buildSamples(sources, now = Date.now()) {
    const by = Object.fromEntries(sources.map(s => [s.id, s]));
    const samples = [];
    const add = async (label, id, entry, io) => {
        const source = by[id];
        if (!source) return null;
        const verdict = await source.decide(entry, io);
        if (!verdict?.include) return null;
        const sample = { label, source, entry, verdict };
        samples.push(sample);
        return sample;
    };
    const ago = m => now - m * 60_000;
    const DC_URL = 'https://gall.dcinside.com/mgallery/board/view/?id=capcommh&no=1522725'; // 실제 글(버튼을 눌러도 열리도록)
    const dcEntry = (title, mins) => ({ key: 'dc-sample', title: parse.cleanDcTitle(title), url: DC_URL, at: ago(mins), num: 1 });
    const dcHtml = inner => `<div class="write_div"><div>${inner}</div></div><div class="btn_recommend_box"></div>`;
    const io = html => ({ fetchText: async () => html });

    // 공식(스팀 한국어 공지)
    const ev = (gid, name, body, mins) => ({ gid, event_name: name, rtime32_start_time: Math.floor(ago(mins) / 1000), announcement_body: { body } });
    const steam = parse.parseSteamEvents(JSON.stringify({ events: [
        ev('s1', '업데이트 개요 (Ver.1.043.00.00)', ['[h2][b]배포일[/b][/h2]', '[b]2026년 11월 12일(목)[/b]', '[h2][b]주요 추가 요소 / 사양 변경[/b][/h2]', '[h2][b]오류 수정 / 게임 밸런스 조정 외[/b][/h2]', '[list]', '[*] 일부 AMD 그래픽 카드에서 강제 종료 현상을 개선했습니다', '[*] 일부 통신 환경에서 통신 오류를 개선했습니다', '[*] 일부 무기의 모션 값을 조정했습니다', '[/list]'].join('\n'), 30),
        ev('s2', '업데이트 개요 (Ver.1.044)', ['[h2][b]배포일[/b][/h2]', '[b]2026년 12월 3일(목)[/b]', '[h2][b]주요 추가 요소 / 사양 변경[/b][/h2]', '[h2][b]오류 수정 / 게임 밸런스 조정 외[/b][/h2]', '[h3][b]【거점 / 시설 관련】[/b][/h3]', '[h3][b]【몬스터 관련】[/b][/h3]', '[h3][b]【플레이어 관련】[/b][/h3]'].join('\n'), 60),
        ev('s3', '업데이트 Ver1.044 점검 안내', '점검 기간 2026년 12월 3일(목) 10:00 ~ 12:30', 90),
        ev('s4', 'Update Summary (Ver.1.043.00.01)', 'English only body', 120),
    ] }));
    await add('공식 · 패치노트 (수정 내용 목록)', 'official', steam[0]);
    await add('공식 · 큰 업데이트 (변경 분야 표시)', 'official', steam[1]);
    await add('공식 · 점검 안내', 'official', steam[2]);
    await add('공식 · 영문 공지를 한글 제목으로 (본문 없음)', 'official', steam[3]);

    // 디시(제목으로 분류하고, 패치노트·행사 글은 본문을 열어 확인)
    const OFF_LINK = 'https://info.monsterhunter.com/wilds/update/ko-kr/Ver.1.042.00.03.html';
    await add('디시 · 점검 예고', 'dc', dcEntry('내일 오전 10시 와일즈 점검 및 패치 예정.jpg', 45));
    await add('디시 · 패치노트 (사진뿐 → 디시 제보로 표기)', 'dc', dcEntry('Ver.1.043 패치노트.jpg', 40), io(dcHtml('<img src="a.jpg">')));
    const official = await add('디시 · 패치노트 (공식 링크 확인 → 공식으로 표기)', 'dc', dcEntry('Ver.1.042.00.03 패치노트 공개', 35), io(dcHtml(`공식 페이지 ${OFF_LINK} 입니다 확인해 보세요 감사합니다`)));
    await add('디시 · 행사 참여 (본문에서 와일즈·어센던스 참여 확인)', 'dc', dcEntry('파리 게임 위크 공식 일정 안내.jpg', 50), io(dcHtml('몬스터헌터 어센던스 보스 챌린지 진행자 안내 개발자 프레젠테이션 일정 정리입니다')));
    await add('디시 · 신규 콘텐츠', 'dc', dcEntry('어센던스 신규 소형몹 "간드론"', 55));
    await add('디시 · 일반 소식', 'dc', dcEntry('몬헌 와일즈 사냥왕 결정전 챔피언십 우승자.jpg', 65));

    // 유튜브(일반 메시지 + 영상 임베드)
    const yt = parse.parseYoutubePlaylist(JSON.stringify({ items: [{ snippet: { title: '몬스터헌터 와일즈 어센던스 - 무기 소개 영상: 건랜스', publishedAt: new Date(ago(20)).toISOString(), resourceId: { videoId: 'rVIKWBd_280' } } }] }));
    await add('유튜브 · 새 영상 (영상 임베드)', 'youtube', yt[0]);

    // REFramework
    const gh = parse.parseGithubReleases(JSON.stringify([
        { id: 11, name: 'REF Nightly 01438', tag_name: 'nightly-01438', html_url: 'https://github.com/praydog/REFramework-nightly/releases', published_at: new Date(ago(10)).toISOString(), prerelease: true, draft: false, body: '## Changes\n- Fix crash on RE Engine games\n- Update offsets' },
        { id: 12, name: 'REF Release 1.5.8', tag_name: 'v1.5.8', html_url: 'https://github.com/praydog/REFramework-nightly/releases', published_at: new Date(ago(15)).toISOString(), prerelease: false, draft: false, body: '' },
    ]));
    await add('REFramework · 새 릴리즈 (프리릴리즈, 변경 내용 있음)', 'reframework', gh[0]);
    await add('REFramework · 새 릴리즈 (정식, 설명 없음)', 'reframework', gh[1]);

    return { samples, officialSample: official, steamDetail: steam[0] ? { entry: steam[0], verdict: await by.official.decide(steam[0]) } : null };
}

// 모든 임베드 종류를 테스트 채널에 올린다. edit 가 있으면 "한 카드가 제보 → 공식 링크 → 스팀 상세로 바뀌는 흐름"도 보여 준다.
async function previewSamples({ sources, post, edit, emojiIds = {}, wait = ms => new Promise(r => setTimeout(r, ms)), now = Date.now() }) {
    const { samples, officialSample, steamDetail } = await buildSamples(sources, now);
    const fallback = samples.find(s => s.source.id === 'official');
    const canFlow = !!(edit && officialSample && steamDetail);
    const total = samples.length + (fallback ? 1 : 0) + (canFlow ? 1 : 0);
    await post({ content: `-# 테스트 미리보기 · 모든 알림 모양 샘플 (실제 판정 코드를 통과시켜 만든 가짜 소식, 운영 기록과 무관)`, allowedMentions: { parse: [] } });
    let n = 0;
    for (const s of samples) {
        n++;
        await post({ content: `-# 샘플 ${n}/${total} · ${s.label}`, allowedMentions: { parse: [] } });
        await post(buildPayload(s.source, s.entry, s.verdict, emojiIds));
    }
    // 봇 이모지가 없을 때(등록 전) 보이는 기본 모양
    if (fallback) {
        n++;
        await post({ content: `-# 샘플 ${n}/${total} · 봇 이모지가 없을 때의 기본 모양 (공식 카드)`, allowedMentions: { parse: [] } });
        await post(buildPayload(fallback.source, fallback.entry, fallback.verdict, {}));
    }
    // 한 카드가 단계적으로 바뀌는 흐름(같은 메시지를 수정)
    let lifecycle = false;
    if (canFlow) {
        n++;
        await post({ content: `-# 샘플 ${n}/${total} · 한 카드가 바뀌는 흐름: 제보 → 공식 링크 확인 → 스팀 상세 (같은 메시지를 4초 간격으로 수정)`, allowedMentions: { parse: [] } });
        const fan = { ...officialSample.verdict, title: undefined, sourceLabel: undefined, emojiSource: undefined, url: undefined, note: undefined };
        const id = await post(buildPayload(officialSample.source, { ...officialSample.entry, title: 'Ver.1.042.00.03 패치 예정.jpg' }, fan, emojiIds));
        await wait(4000);
        await edit(id, buildPayload(officialSample.source, officialSample.entry, officialSample.verdict, emojiIds));
        await wait(4000);
        const official = sources.find(s => s.id === 'official');
        await edit(id, buildPayload(official, steamDetail.entry, { ...steamDetail.verdict, url: officialSample.verdict.url }, emojiIds));
        lifecycle = true;
    }
    return { samples: samples.length + (fallback ? 1 : 0) + (lifecycle ? 1 : 0), labels: samples.map(s => s.label) };
}

module.exports = {
    startNewsWatcher, getNewsStatus, getNewsPosts, forgetNewsPost, sendCustomNews, createWatcher, buildSources, buildPayload, modernizeCardJson, backfillCardImage, cardPostUrl, setCardImage, getCardFields, setCardText, fetchPostImages, downloadImage, blockImageAuthor, NEWS_CHANNEL_ID, EMOJI_NAMES, EmptyListError,
    collectRecent, previewRecent, previewSamples, buildSamples, fetchEmojiIds, NEWS_TEST_GUILD_ID, NEWS_TEST_CHANNEL_ID,
    officialUpdateVerdict, upgradeOfficialCard, upgradeYoutubeCard,
};
