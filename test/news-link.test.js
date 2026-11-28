const assert = require('node:assert/strict');
const test = require('node:test');
const { Collection } = require('discord.js');
const { newsLinkKey, pageMetadata } = require('../news/link');
const { buildPayload, sendCustomNews } = require('../news/watcher');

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
