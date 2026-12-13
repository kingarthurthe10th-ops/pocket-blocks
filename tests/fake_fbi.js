// Acts like FBI's Remote Install ("Receive URLs over the network") on port 5000, for testing Send to my 3DS:
// reads the URL, downloads it (whole, then in two ranged parts) and answers with one byte like FBI does when done.
const net = require('net'), http = require('http');
const get = (url, range) => new Promise((resolve, reject) => {
	http.get(url, { headers: range ? { Range: range } : {} }, res => {
		const parts = []; res.on('data', d => parts.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts), headers: res.headers }));
	}).on('error', reject);
});
net.createServer(sock => {
	let buf = Buffer.alloc(0);
	sock.on('data', async d => {
		buf = Buffer.concat([buf, d]);
		if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
		const url = buf.slice(4, 4 + buf.readUInt32BE(0)).toString();
		console.log('FAKE FBI got URL', url);
		const whole = await get(url);
		const a = await get(url, 'bytes=0-99999'), b = await get(url, 'bytes=100000-');
		const joined = Buffer.concat([a.body, b.body]);
		console.log('FAKE FBI whole', whole.status, whole.body.length, 'ranged', a.status, b.status, a.headers['content-range'], b.headers['content-range'],
			'parts match', joined.equals(whole.body), 'CIA header', whole.body.readUInt32LE(0) === 0x2020);
		sock.write(Buffer.from([1]));
		setTimeout(() => process.exit(0), 300);
	});
}).listen(5000, () => console.log('FAKE FBI listening on 5000'));
