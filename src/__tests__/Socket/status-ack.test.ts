import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import P from 'pino'
import type { BinaryNode } from '../../WABinary'

class FakeWebSocket extends EventEmitter {
	static readonly CONNECTING = 0
	static readonly OPEN = 1
	static readonly CLOSING = 2
	static readonly CLOSED = 3

	static readonly written = new EventEmitter()

	readyState: number = FakeWebSocket.OPEN

	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		FakeWebSocket.written.emit('frame', Buffer.from(data))
		cb?.()
	}

	close() {
		this.readyState = FakeWebSocket.CLOSED
		this.emit('close')
	}
}

jest.unstable_mockModule('ws', () => ({ __esModule: true, default: FakeWebSocket }))

const { DEF_CALLBACK_PREFIX, DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

const logger = P({ level: 'silent' })

const deliver = (ws: EventEmitter, node: BinaryNode) => {
	const childTag = Array.isArray(node.content) ? node.content[0]?.tag : ''

	for (const [attr, value] of Object.entries(node.attrs)) {
		ws.emit(`${DEF_CALLBACK_PREFIX}${node.tag},${attr}:${value},${childTag}`, node)
		ws.emit(`${DEF_CALLBACK_PREFIX}${node.tag},${attr}:${value}`, node)
		ws.emit(`${DEF_CALLBACK_PREFIX}${node.tag},${attr}`, node)
	}

	ws.emit(`${DEF_CALLBACK_PREFIX}${node.tag},,${childTag}`, node)
	ws.emit(`${DEF_CALLBACK_PREFIX}${node.tag}`, node)
}

const readFrame = (frame: Buffer) => {
	const start = frame.subarray(0, NOISE_WA_HEADER.length).equals(NOISE_WA_HEADER) ? NOISE_WA_HEADER.length : 0
	const payloadLen = (frame[start]! << 16) | (frame[start + 1]! << 8) | frame[start + 2]!
	return decodeBinaryNode(frame.subarray(start + 3, start + 3 + payloadLen))
}

const emitAndCollectAcks = async (nodes: BinaryNode[], config: { shouldIgnoreJid?: (jid: string) => boolean } = {}) => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: '1234567890:1@s.whatsapp.net', name: 'Test User' }

	const acks: BinaryNode[] = []
	const onFrame = (frame: Buffer) => {
		void readFrame(frame)
			.then(stanza => {
				if (stanza.tag === 'ack') {
					acks.push(stanza)
				}
			})
			.catch(() => {
				// Ignore handshake frames that aren't binary nodes
			})
	}

	FakeWebSocket.written.on('frame', onFrame)

	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, ...config, auth: state, logger })

	try {
		for (const node of nodes) {
			deliver(sock.ws as unknown as EventEmitter, node)
		}

		await new Promise(resolve => setTimeout(resolve, 60))
		return acks
	} finally {
		FakeWebSocket.written.off('frame', onFrame)
		await sock.end(new Error('Test completed'))
		await clear()
	}
}

describe('<status> stanza', () => {
	it('acks live media status stanza with class="status" and participant', async () => {
		const acks = await emitAndCollectAcks([
			{
				tag: 'status',
				attrs: {
					id: '3A85E9AC0F344704A7A15B8134A0696A',
					from: 'status@broadcast',
					participant: '1234567890@lid',
					type: 'media'
				}
			}
		])

		expect(acks).toHaveLength(1)
		expect(acks[0]?.attrs).toEqual({
			id: '3A85E9AC0F344704A7A15B8134A0696A',
			to: 'status@broadcast',
			class: 'status',
			participant: '1234567890@lid',
			type: 'media'
		})
	})

	it('acks offline status stanzas through offlineNodeProcessor', async () => {
		const acks = await emitAndCollectAcks([
			{
				tag: 'status',
				attrs: {
					id: 'STATUS_OFFLINE_1',
					from: 'status@broadcast',
					participant: '1111111111@lid',
					type: 'text',
					offline: '0'
				}
			},
			{
				tag: 'status',
				attrs: {
					id: 'STATUS_OFFLINE_2',
					from: 'status@broadcast',
					participant: '2222222222@lid',
					type: 'reaction',
					offline: '1'
				}
			}
		])

		expect(acks.map(a => a.attrs)).toEqual([
			{
				id: 'STATUS_OFFLINE_1',
				to: 'status@broadcast',
				class: 'status',
				participant: '1111111111@lid',
				type: 'text'
			},
			{
				id: 'STATUS_OFFLINE_2',
				to: 'status@broadcast',
				class: 'status',
				participant: '2222222222@lid',
				type: 'reaction'
			}
		])
	})

	it('acks ignored JID status stanzas without an error code', async () => {
		const acks = await emitAndCollectAcks(
			[
				{
					tag: 'status',
					attrs: {
						id: 'STATUS_IGNORED_1',
						from: 'status@broadcast',
						type: 'media'
					}
				}
			],
			{ shouldIgnoreJid: jid => jid === 'status@broadcast' }
		)

		expect(acks).toHaveLength(1)
		expect(acks[0]?.attrs).toEqual({
			id: 'STATUS_IGNORED_1',
			to: 'status@broadcast',
			class: 'status',
			type: 'media'
		})
	})
})
