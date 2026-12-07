import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { AsyncLocalStorage } from 'async_hooks'
import P from 'pino'
import type { AuthenticationCreds, Contact, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from '../../Types'
import { addTransactionCapability, assertMeId, initAuthCreds } from '../../Utils/auth-utils'

const logger = P({ level: 'silent' })

/** In-memory key store wrapped with transactions; `writes` records every set() that reached the store. */
const makeTxStore = () => {
	const data: SignalDataSet = {}
	const writes: SignalDataSet[] = []
	const store: SignalKeyStore = {
		get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
			const result: Record<string, SignalDataTypeMap[T]> = {}
			for (const id of ids) {
				const value = data[type]?.[id]
				if (value !== undefined && value !== null) result[id] = value
			}

			return result
		},
		set(update) {
			writes.push(update)
			for (const type of Object.keys(update) as (keyof SignalDataTypeMap)[]) {
				Object.assign((data[type] ??= {}), update[type])
			}
		}
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	return { keys, writes }
}

const credsWithMe = (me?: Partial<Contact>): AuthenticationCreds => ({
	...initAuthCreds(),
	me: me as Contact | undefined
})

describe('assertMeId', () => {
	it('returns me.id when authenticated', () => {
		const creds = credsWithMe({ id: '5511999999999@s.whatsapp.net' })
		expect(assertMeId(creds)).toBe('5511999999999@s.whatsapp.net')
	})

	it('throws Boom 401 when creds.me is undefined', () => {
		const creds = credsWithMe(undefined)
		try {
			assertMeId(creds)
			throw new Error('expected throw')
		} catch (err) {
			expect(err).toBeInstanceOf(Boom)
			expect((err as Boom).output.statusCode).toBe(401)
			expect((err as Error).message).toMatch(/not authenticated/)
		}
	})

	it('throws Boom 401 when me has no id', () => {
		const creds = credsWithMe({})
		expect(() => assertMeId(creds)).toThrow(/not authenticated/)
	})

	it('throws Boom 401 when me.id is empty string', () => {
		const creds = credsWithMe({ id: '' })
		expect(() => assertMeId(creds)).toThrow(/not authenticated/)
	})
})

describe('addTransactionCapability', () => {
	it('holds writes made inside a transaction and commits them once when it ends', async () => {
		const { keys, writes } = makeTxStore()

		await keys.transaction(async () => {
			expect(keys.isInTransaction()).toBe(true)
			await keys.set({ 'lid-mapping': { a: '1' } })
			await keys.set({ 'lid-mapping': { b: '2' } })

			expect(writes).toHaveLength(0)
			expect(await keys.get('lid-mapping', ['a', 'b'])).toEqual({ a: '1', b: '2' })
		}, 'me')

		expect(keys.isInTransaction()).toBe(false)
		expect(writes).toEqual([{ 'lid-mapping': { a: '1', b: '2' } }])
	})

	it('keeps a transaction of one store invisible to another store', async () => {
		const first = makeTxStore()
		const second = makeTxStore()

		await first.keys.transaction(async () => {
			expect(first.keys.isInTransaction()).toBe(true)
			expect(second.keys.isInTransaction()).toBe(false)

			await first.keys.set({ 'lid-mapping': { a: '1' } })
			await second.keys.set({ 'lid-mapping': { a: 'other' } })

			// the second store is outside any transaction: its write goes straight through
			expect(second.writes).toEqual([{ 'lid-mapping': { a: 'other' } }])
			expect(first.writes).toHaveLength(0)
			expect(await first.keys.get('lid-mapping', ['a'])).toEqual({ a: '1' })
		}, 'me')

		expect(first.writes).toEqual([{ 'lid-mapping': { a: '1' } }])
	})

	it('keeps the outer transaction when a transaction of another store is nested in it', async () => {
		const outer = makeTxStore()
		const inner = makeTxStore()

		await outer.keys.transaction(async () => {
			await inner.keys.transaction(async () => {
				expect(outer.keys.isInTransaction()).toBe(true)
				expect(inner.keys.isInTransaction()).toBe(true)

				await outer.keys.set({ 'lid-mapping': { a: 'outer' } })
				await inner.keys.set({ 'lid-mapping': { a: 'inner' } })
				expect(outer.writes).toHaveLength(0)
				expect(inner.writes).toHaveLength(0)
			}, 'inner')

			// the inner transaction is committed, the outer one is still open
			expect(inner.writes).toEqual([{ 'lid-mapping': { a: 'inner' } }])
			expect(inner.keys.isInTransaction()).toBe(false)
			expect(outer.keys.isInTransaction()).toBe(true)
			expect(outer.writes).toHaveLength(0)
		}, 'outer')

		expect(outer.writes).toEqual([{ 'lid-mapping': { a: 'outer' } }])
	})

	it('runs every store on the same AsyncLocalStorage', async () => {
		// Node walks every AsyncLocalStorage that ever called run() on each promise creation.
		// A storage per store (one per socket) made that walk grow with every reconnect.
		const run = jest.spyOn(AsyncLocalStorage.prototype, 'run')
		try {
			for (let i = 0; i < 5; i++) {
				const { keys } = makeTxStore()
				await keys.transaction(async () => {
					await keys.set({ 'lid-mapping': { a: String(i) } })
				}, 'me')
			}

			expect(run).toHaveBeenCalledTimes(5)
			expect(new Set(run.mock.contexts).size).toBe(1)
		} finally {
			run.mockRestore()
		}
	})
})
