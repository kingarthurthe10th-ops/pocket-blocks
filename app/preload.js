// Gives the editor page a small, fixed API into the desktop app.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const listen = channel => cb => {
	const fn = (e, data) => cb(data);
	ipcRenderer.on(channel, fn);
	return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('PocketBlocksHost', {
	chooseFolder: () => ipcRenderer.invoke('pb-choose-folder'),
	build: job => ipcRenderer.invoke('pb-build', job),
	play: job => ipcRenderer.invoke('pb-play', job),
	send: job => ipcRenderer.invoke('pb-send', job),
	reveal: p => ipcRenderer.invoke('pb-reveal', p),
	qr: (file, address) => ipcRenderer.invoke('pb-qr', file, address),
	previewArt: job => ipcRenderer.invoke('pb-preview-art', job),
	onQrProgress: listen('pb-qr-progress'),
	getPrefs: () => ipcRenderer.invoke('pb-get-prefs'),
	setPrefs: p => ipcRenderer.invoke('pb-set-prefs', p),
	relayStart: () => ipcRenderer.invoke('pb-relay-start'),
	relayStop: () => ipcRenderer.invoke('pb-relay-stop'),
	onLog: listen('pb-log'),
	net: {
		fetch: (url, body) => ipcRenderer.invoke('pb-fetch', url, body),
		host: (title, room, mode, server, p2p) => ipcRenderer.invoke('pb-net-host', title, room, mode, server, p2p),
		find: (title, mode, server) => ipcRenderer.invoke('pb-net-find', title, mode, server),
		join: (title, room, mode, server, p2p) => ipcRenderer.invoke('pb-net-join', title, room, mode, server, p2p),
		leave: () => ipcRenderer.send('pb-net-leave'),
		send: (msg, to) => ipcRenderer.send('pb-net-send', msg, to),
		setShared: (name, value) => ipcRenderer.send('pb-net-shared', name, value),
		onState: listen('pb-net-state'),
		onEvent: listen('pb-net-event'),
		onShared: listen('pb-net-shared')
	}
});
