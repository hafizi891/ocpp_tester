import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { getSession } from '../api';
import { Dialog } from '../ui';

// A shell on a Pi, for super admins. The server SSHes to the Pi over the VPN and relays it
// (backend/terminal.js); closing the dialog ends the SSH session.

export default function PiTerminal({ pi, onClose }) {
  const box = useRef(null);
  const [status, setStatus] = useState('Connecting over the VPN…');

  useEffect(() => {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, Consolas, monospace',
      fontSize: 13,
      scrollback: 5000,
      theme: { background: '#0f1729', foreground: '#e6ebf5', cursor: '#e6ebf5' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current);
    fit.fit();
    term.focus();

    const socket = io('/terminal', { auth: { token: getSession()?.token || '' }, transports: ['websocket'], reconnection: false });
    let ended = false;
    const end = text => {
      if (ended) return;
      ended = true;
      setStatus(`Closed: ${text}`);
      term.write(`\r\n\x1b[33m[${text}]\x1b[0m\r\n`);
    };
    socket.on('connect', () => socket.emit('open', { serial: pi.serial, cols: term.cols, rows: term.rows }));
    socket.on('connect_error', err => end(err.message));
    socket.on('ready', r => setStatus(`Connected to ${r.user}@${r.host}`));
    socket.on('data', d => term.write(typeof d === 'string' ? d : new Uint8Array(d)));
    socket.on('closed', end);
    socket.on('disconnect', () => end('disconnected'));

    // Socket.IO messages are capped at 16 kB on the server, so long pastes go in pieces
    const typed = term.onData(text => {
      for (let i = 0; i < text.length; i += 4096) socket.emit('input', text.slice(i, i + 4096));
    });
    const resized = term.onResize(({ cols, rows }) => socket.emit('resize', { cols, rows }));
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(box.current);

    return () => {
      observer.disconnect();
      typed.dispose();
      resized.dispose();
      socket.disconnect();
      term.dispose();
    };
  }, [pi.serial]);

  return (
    <Dialog title={`Terminal on ${pi.name || pi.serial}`} open onClose={onClose} wide>
      <div className="stack">
        <p className="quiet tiny" role="status">{status}</p>
        <div ref={box} className="terminal-box" />
        <p className="hint">Every session is in the activity log. It closes after 15 minutes without typing.</p>
      </div>
    </Dialog>
  );
}
