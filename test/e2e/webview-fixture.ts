import { webviewFixture } from '../helpers/webview-fixture.js';

const fixture = await webviewFixture(true);
const origin = await fixture.app.listen({ host: '127.0.0.1', port: 0 });
console.log(JSON.stringify({ url: origin + '/fixture-open' }));
const close = async () => { await fixture.close(); process.exit(0); };
process.once('SIGTERM', close);
process.once('SIGINT', close);
