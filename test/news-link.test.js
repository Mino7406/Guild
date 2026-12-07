const assert = require('node:assert/strict');
const test = require('node:test');
const { Collection } = require('discord.js');
const { newsLinkKey, pageMetadata, metaCollector } = require('../news/link');
const { buildPayload, sendCustomNews, setCardText } = require('../news/watcher');

test('기존 수동 소식을 편집하면 출처 줄과 갤러리명만 제거한다', () => {
    const payload = buildPayload({ id: 'dc', label: '길드봇' }, {
        title: '겨울축제 시작 - 몬스터헌터 시리즈 마이너 갤러리', url: 'https://example.com/news', at: Date.now(),
    }, { kind: { label: '커뮤니티' }, imageUrl: 'https://example.com/image.png' });
    const before = payload.components[0].toJSON();
    const [after] = setCardText([before], { title: before.components[1].content.slice(4), body: '' });
    assert.deepEqual(after.components, [{ ...before.components[1], content: '### 겨울축제 시작' }, ...before.components.slice(2)]);
    assert.equal(before.components[0].content, '-# 커뮤니티 · 길드봇');
});

test('페이지 메타데이터에서 제목과 상대 경로 이미지를 읽는다', () => {
    const html = `<title>대체 제목</title>
        <meta content='업데이트 &amp; 이벤트' property='og:title'>
        <meta property="og:image" content="/news/image.png">`;
    assert.deepEqual(pageMetadata(html, 'https://example.com/news/1'), {
        title: '업데이트 & 이벤트', imageUrl: 'https://example.com/news/image.png',
    });
    assert.equal(pageMetadata('<title> 공지 사항 </title>', 'https://example.com').title, '공지 사항');
    assert.equal(pageMetadata('<title>새 소식 - 몬스터헌터 시리즈 마이너 갤러리</title>', 'https://gall.dcinside.com').title, '새 소식');
});

test('추적 파라미터와 페이지 앵커가 달라도 같은 소식 링크로 비교한다', () => {
    assert.equal(newsLinkKey('https://example.com/news?id=5&utm_source=share#top'), 'https://example.com/news?id=5');
    assert.equal(newsLinkKey('https://youtu.be/abcdefghijk?t=30'), newsLinkKey('https://youtube.com/shorts/abcdefghijk'));
    // 스팀 공지는 언어 표시(?l=koreana)·주소 모양이 달라도 같은 공지로 본다
    const steam = newsLinkKey('https://store.steampowered.com/news/app/2246340/view/668383840418398783?l=koreana');
    assert.equal(newsLinkKey('https://store.steampowered.com/news/app/2246340/view/668383840418398783'), steam);
    assert.equal(newsLinkKey('https://store.steampowered.com/news/app/2246340/view/668383840418398783/?l=english&snr=1_2108_9__2107'), steam);
    assert.notEqual(newsLinkKey('https://store.steampowered.com/news/app/2246340/view/668380665149915562'), steam);
    assert.equal(newsLinkKey('https://steamcommunity.com/games/2246340/announcements/detail/668383840418398783'), steam);
});

test('유튜브 커뮤니티 게시물은 공유 파라미터(si)·주소 모양이 달라도 같은 게시물 링크로 비교한다', () => {
    const post = 'https://www.youtube.com/post/UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG';
    assert.equal(newsLinkKey('https://youtube.com/post/UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG?si=fbXBLtQh8gt-ECAi'), post);
    assert.equal(newsLinkKey('https://m.youtube.com/post/UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG/'), post);
    assert.equal(newsLinkKey('https://www.youtube.com/channel/UCxxxxxxxxxxxxxxxxxxxxxx/community?lb=UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG'), post);
    assert.equal(newsLinkKey('https://www.youtube.com/@CapcomKorea/community?lb=UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG&si=x'), post);
    assert.notEqual(newsLinkKey('https://www.youtube.com/post/UgkxOtherPostId0000000000000000000'), post);
});

test('유튜브 게시물 이미지는 정사각형으로 잘린 미리보기 대신 원본 비율 이미지를 쓴다', () => {
    const post = 'https://www.youtube.com/post/UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG';
    const tag = src => `<meta property="og:title" content="굿즈"><meta property="og:image" content="${src}">`;
    const cropped = 'https://yt3.ggpht.com/hQqG41qVeNF981rijQ8WXov=s1380-c-fcrop64=1,26ca0000d935ffff-nd-v1?days_since_epoch=20794';
    assert.equal(pageMetadata(tag(cropped), post).imageUrl, 'https://yt3.ggpht.com/hQqG41qVeNF981rijQ8WXov=s1600');
    assert.equal(pageMetadata(tag('https://yt3.googleusercontent.com/abc=s900-c-k-nd'), post).imageUrl, 'https://yt3.googleusercontent.com/abc=s1600');
    // 유튜브 게시물이 아닌 페이지, 유튜브 이미지 서버가 아닌 주소는 그대로
    assert.equal(pageMetadata(tag(cropped), 'https://example.com/news').imageUrl, cropped);
    assert.equal(pageMetadata(tag('https://example.com/a=b.png'), post).imageUrl, 'https://example.com/a=b.png');
});

// 유튜브 게시물 페이지는 1MB 가까이 되고 제목 태그가 900KB 넘어서, 그것도 첫 </head> 뒤에 나온다
const feed = (collector, page, size) => {
    let read = 0;
    while (read < page.length) {
        const piece = page.slice(read, read + size);
        read += piece.length;
        if (collector.push(piece)) break;
    }
    return read;
};

test('제목 태그가 페이지 한참 뒤에 있어도 조각으로 읽으며 태그만 모으고, 제목·이미지를 찾으면 멈춘다', () => {
    const url = 'https://www.youtube.com/post/UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG';
    const filler = `<script>var a="${'x'.repeat(100_000)}";</script>`;
    // 채널 이름은 메타 태그에 없고, og 태그보다 10KB쯤 뒤의 페이지 데이터(authorText)에 있다
    const page = `<html><head>${filler.repeat(8)}</head><body>${filler}<title>캡콤 스토어 서울 - YouTube</title>`
        + `<meta property="og:title" content="캡콤 스토어 서울 개최 &amp; 굿즈"><meta property="og:image" content="https://yt3.ggpht.com/post.jpg">`
        + `<script>var ytInitialData = {"x":"${'z'.repeat(10_000)}","authorText":{"runs":[{"text":"캡콤\\u0026아시아","navigationEndpoint":{}}]}};</script>${filler.repeat(3)}</body></html>`;
    const collector = metaCollector(url);
    const read = feed(collector, page, 65_521);   // 태그가 조각 경계에 걸리도록 어중간한 크기
    assert.ok(read < page.length, '제목·이미지·채널 이름을 찾은 뒤에는 더 읽지 않는다');
    assert.deepEqual(pageMetadata(collector.html(), url), { title: '캡콤 스토어 서울 개최 & 굿즈', imageUrl: 'https://yt3.ggpht.com/post.jpg' });
    assert.equal(collector.author(), '캡콤&아시아');
    assert.ok(collector.html().length < 1_000, '페이지 전체를 메모리에 들고 있지 않는다');
});

test('태그가 어느 위치에서 조각으로 잘려도 제목과 이미지를 읽는다', () => {
    const page = `<head><script>a<b</script></head><body><title>대체 제목</title><meta property="og:title" content="게시물 제목"><meta content="/i.png" property="og:image"></body>`;
    for (let cut = 1; cut < page.length; cut++) {
        const collector = metaCollector('https://example.com/p');
        collector.push(page.slice(0, cut));
        collector.push(page.slice(cut));
        assert.deepEqual(pageMetadata(collector.html(), 'https://example.com/p'), { title: '게시물 제목', imageUrl: 'https://example.com/i.png' }, `cut=${cut}`);
    }
});

test('보통 페이지는 예전처럼 </head> 안에 제목이 있으면 거기서 멈추고 본문 태그는 보지 않는다', () => {
    const page = `<html><head><title>공지</title></head><body><meta property="og:image" content="https://ads.example/x.png">${'y'.repeat(200_000)}</body></html>`;
    const collector = metaCollector('https://example.com');
    const read = feed(collector, page, 4_096);
    assert.ok(read < 10_000, '</head> 에서 멈춘다');
    assert.deepEqual(pageMetadata(collector.html(), 'https://example.com'), { title: '공지', imageUrl: undefined });
});

test('공식 업데이트 페이지 주소에서만 버전을 읽는다(다른 주소에 섞여 있으면 무시)', () => {
    const { officialUpdateVersion } = require('../news/parse');
    assert.equal(officialUpdateVersion('https://info.monsterhunter.com/wilds/update/ko-kr/Ver.1.043.00.00.html'), '1.043.00.00');
    assert.equal(officialUpdateVersion('https://info.monsterhunter.com/wilds/update/en-us/Ver.1.043.00.00.html?x=1'), '1.043.00.00');
    assert.equal(officialUpdateVersion('https://info.monsterhunter.com/wilds/update/ko-kr/'), null);
    assert.equal(officialUpdateVersion('https://example.com/?u=https://info.monsterhunter.com/wilds/update/ko-kr/Ver.1.043.00.00.html'), null);
});

test('기존 카드의 유튜브 링크와 중복되면 새 메시지를 전송하지 않는다', async () => {
    const url = 'https://www.youtube.com/watch?v=abcdefghijk';
    const payload = buildPayload({ id: 'youtube', label: '유튜브' }, { title: '영상', url, at: Date.now() }, { kind: { label: '영상' } });
    const message = { id: '1', author: { id: 'bot' }, components: payload.components };
    const channel = {
        isTextBased: () => true,
        messages: { fetch: async () => new Collection([[message.id, message]]) },
        send: () => assert.fail('중복 카드를 전송함'),
    };
    const client = { user: { id: 'bot' }, channels: { fetch: async () => channel } };
    assert.deepEqual(await sendCustomNews(client, { url: 'https://youtu.be/abcdefghijk' }), { message, duplicate: true });
});

test('관리자 소식 모양으로 올라간 유튜브 게시물·영상 카드는 자동 유튜브 카드 모양으로 고치고, 이미 고친 카드는 건드리지 않는다', async () => {
    const { upgradeYoutubeCard } = require('../news/watcher');
    const POST = 'https://www.youtube.com/post/UgkxDO9a34lAzG5qLNPFvlPhLn_70U1MVuNG';
    const at = Date.UTC(2026, 11, 7, 4, 31);   // 12월 7일(한국 시간)
    const cropped = 'https://yt3.ggpht.com/abc=s1380-c-fcrop64=1,26ca0000d935ffff-nd-v1';
    const old = buildPayload({ id: 'custom', label: '길드봇' }, { url: `${POST}?si=x`, title: '🎮 서울에서 만나는 캡콤 공식 굿즈!', at },
        { kind: { id: 'custom', label: '유튜브' }, detailMax: 1500, url: `${POST}?si=x`, imageUrl: cropped }, {}).components.map(c => c.toJSON());
    const asked = [];
    const resolve = async url => { asked.push(url); return { youtube: 'post', channel: '캡콤아시아', title: '다른 제목', imageUrl: 'https://yt3.ggpht.com/abc=s1600', url: POST }; };
    const next = await upgradeYoutubeCard(old, { youtube: '333' }, { at, resolve });
    assert.deepEqual(asked, [POST]);
    assert.deepEqual(texts(next), ['-# 새 소식 · 캡콤아시아 유튜브', '### 🎮 서울에서 만나는 캡콤 공식 굿즈!', '-# 12월 7일']);
    assert.equal(next[0].accent_color, 0xff0000);
    assert.match(next[0].components[0].accessory.media.url, /emojis\/333\.png/);   // 오른쪽 유튜브 아이콘
    const gallery = next[0].components.find(x => x.type === 12);
    assert.equal(gallery.items[0].media.url, 'https://yt3.ggpht.com/abc=s1600', '잘린 미리보기 사진은 원본 비율 사진으로');
    assert.equal(buttonUrl(next), POST);
    assert.equal(await upgradeYoutubeCard(next, { youtube: '333' }, { at, resolve }), null, '이미 유튜브 카드면 그대로');
    assert.equal(asked.length, 1, '이미 유튜브 카드면 링크도 읽지 않는다');
    // 채널 이름을 못 읽으면(링크 읽기 실패) 고치지 않고 다음 기회에 다시
    assert.equal(await upgradeYoutubeCard(old, {}, { at, resolve: async () => ({ youtube: 'post', url: POST }) }), null);
    // 관리자 소식 모양 영상 카드: 작은 영상 썸네일 사진 대신 영상 카드의 큰 썸네일
    const VIDEO = 'https://www.youtube.com/watch?v=rVIKWBd_280';
    const oldVideo = buildPayload({ id: 'custom', label: '길드봇' }, { url: VIDEO, title: '무기 소개 영상', at },
        { kind: { id: 'custom', label: '유튜브' }, detail: '건랜스', detailMax: 1500, url: VIDEO, imageUrl: 'https://i.ytimg.com/vi/rVIKWBd_280/hqdefault.jpg' }, {}).components.map(c => c.toJSON());
    const video = await upgradeYoutubeCard(oldVideo, {}, { at, resolve: async () => ({ youtube: 'video', channel: '캡콤아시아', url: VIDEO }) });
    assert.deepEqual(texts(video), ['-# 새 영상 · 캡콤아시아 유튜브', '### 무기 소개 영상', '건랜스', '-# 12월 7일']);
    const media = video[0].components.filter(x => x.type === 12).map(x => x.items[0].media.url);
    assert.deepEqual(media, ['https://i.ytimg.com/vi/rVIKWBd_280/maxresdefault.jpg']);
    // 유튜브가 아닌 카드는 대상이 아니다
    const other = buildPayload({ id: 'custom', label: '길드봇' }, { url: 'https://example.com/news', title: '소식', at }, { kind: { id: 'custom', label: '웹 소식' }, url: 'https://example.com/news' }, {}).components.map(c => c.toJSON());
    assert.equal(await upgradeYoutubeCard(other, {}, { at, resolve }), null);
});

// 공식 업데이트 상세 페이지(실제 페이지 구조를 줄인 것)
const OFFICIAL_URL = 'https://info.monsterhunter.com/wilds/update/ko-kr/Ver.1.043.00.00.html';
const OFFICIAL_PAGE = `<html><head><title>Ver.1.043.00.00｜Update Information｜MONSTER HUNTER WILDS｜CAPCOM</title></head><body>`
    + `<dl class="detail_list"><div><dt><span>배포 일시</span></dt><dd><ul><li>2026년 12월 3일(목) JST_13:30(UTC_4:30)</li></ul></dd></div></dl>`
    + `<div class="content"><h3 class="content_ttl"><span class="content_ttl_txt">주요 추가 요소 / 사양 변경</span></h3><div class="content_inner"><h4 class="content_inner_heading"><span class="content_inner_heading_txt">【시스템】</span></h4><ul class="content_inner_list">`
    + `<li class="content_inner_txt"><p class="content_inner_lead">・Nintendo Switch 2 버전과의 크로스 플레이가 지원됩니다.</p></li></ul></div></div>`
    + `<div class="content"><h3 class="content_ttl"><span class="content_ttl_txt">오류 수정 / 게임 밸런스 조정 외</span></h3><div class="content_inner"><ul class="content_inner_list"><li class="content_inner_txt"><p class="content_inner_lead">・텍스트 오탈자가 수정됩니다.</p></li></ul></div></div></body></html>`;
const texts = json => {
    const out = [];
    (function walk(x) { if (!x || typeof x !== 'object') return; if (typeof x.content === 'string') out.push(x.content); Object.values(x).forEach(walk); })(json);
    return out;
};
const buttonUrl = json => { let u; (function walk(x) { if (!x || typeof x !== 'object') return; if (x.style === 5 && x.url) u = x.url; Object.values(x).forEach(walk); })(json); return u; };

test('공식 업데이트 링크만 넣어 직접 올리면 자동 알림과 같은 공식 카드로 올린다(공식 페이지는 브라우저 UA 로 읽는다)', async () => {
    const realFetch = global.fetch;
    const requests = [];
    global.fetch = async (url, init = {}) => {
        requests.push({ url: String(url), ua: init.headers?.['User-Agent'] ?? '' });
        return new Response(OFFICIAL_PAGE, { status: 200 });
    };
    let sentPayload;
    const channel = {
        isTextBased: () => true,
        messages: { fetch: async () => new Collection() },
        send: async payload => { sentPayload = payload; return { id: 'm1' }; },
    };
    const client = { user: { id: 'bot' }, channels: { fetch: async () => channel } };
    try {
        await sendCustomNews(client, { url: OFFICIAL_URL });
    } finally { global.fetch = realFetch; }
    assert.deepEqual(requests.map(r => r.url), [OFFICIAL_URL]);
    assert.match(requests[0].ua, /Chrome/);   // GuildBot UA 는 공식 사이트가 403 으로 막는다
    const json = sentPayload.components[0].toJSON();
    assert.deepEqual(texts(json), [
        '-# 패치노트 · Update Information',
        '### Ver.1.043.00.00 업데이트',
        'Nintendo Switch 2 버전과의 크로스 플레이가 지원됩니다. · 텍스트 오탈자가 수정됩니다.',
        '-# 배포일 2026년 12월 3일(목) · 주요 추가 요소 / 사양 변경 · 오류 수정 / 게임 밸런스 조정 외',
    ]);
    assert.equal(json.accent_color, 0xd9822b);
    assert.equal(buttonUrl(json), OFFICIAL_URL);
});

test('링크만 넣어 올렸던 예전 공식 링크 카드는 공식 카드로 고치고(아이콘·요약·배포일), 이미 고친 카드는 건드리지 않는다', async () => {
    const { upgradeOfficialCard } = require('../news/watcher');
    const old = buildPayload({ id: 'custom', label: '길드봇' }, { url: OFFICIAL_URL, title: 'Ver.1.043.00.00 업데이트', at: Date.now() },
        { kind: { id: 'custom', label: '공식 소식' }, detailMax: 1500, url: OFFICIAL_URL }, {}).components.map(c => c.toJSON());
    const got = [];
    const get = async url => { got.push(url); return OFFICIAL_PAGE; };
    const next = await upgradeOfficialCard(old, { official: '99' }, get);
    assert.deepEqual(got, [OFFICIAL_URL]);
    assert.equal(next[0].components[0].type, 9);   // 오른쪽 공식 아이콘이 붙은 섹션
    assert.match(next[0].components[0].accessory.media.url, /emojis\/99\.png/);
    assert.deepEqual(texts(next), [
        '-# 패치노트 · Update Information',
        '### Ver.1.043.00.00 업데이트',
        'Nintendo Switch 2 버전과의 크로스 플레이가 지원됩니다. · 텍스트 오탈자가 수정됩니다.',
        '-# 배포일 2026년 12월 3일(목) · 주요 추가 요소 / 사양 변경 · 오류 수정 / 게임 밸런스 조정 외',
    ]);
    assert.equal(buttonUrl(next), OFFICIAL_URL);
    assert.equal(await upgradeOfficialCard(next, { official: '99' }, get), null, '이미 공식 카드면 그대로');
    assert.equal(got.length, 1, '이미 공식 카드면 공식 페이지도 읽지 않는다');
    // 공식 페이지를 못 읽으면 빈 카드로 바꾸지 않고 다음 기회에 다시
    assert.equal(await upgradeOfficialCard(old, {}, async () => { throw new Error('HTTP 403'); }), null);
    // 관리자가 쓴 제목·내용은 그대로 둔다
    const written = buildPayload({ id: 'custom', label: '길드봇' }, { url: OFFICIAL_URL, title: '스위치2 크로스플레이 업데이트', at: Date.now() },
        { kind: { id: 'custom', label: '공식 소식' }, detail: '오늘 점검 끝나고 적용', detailMax: 1500, url: OFFICIAL_URL }, {}).components.map(c => c.toJSON());
    const kept = texts(await upgradeOfficialCard(written, {}, get));
    assert.deepEqual(kept.slice(0, 3), ['-# 패치노트 · Update Information', '### 스위치2 크로스플레이 업데이트', '오늘 점검 끝나고 적용']);
    // 공식 업데이트 페이지가 아닌 카드는 대상이 아니다
    const other = buildPayload({ id: 'custom', label: '길드봇' }, { url: 'https://example.com/news', title: '소식', at: Date.now() }, { kind: { id: 'custom', label: '웹 소식' }, url: 'https://example.com/news' }, {}).components.map(c => c.toJSON());
    assert.equal(await upgradeOfficialCard(other, {}, get), null);
});
