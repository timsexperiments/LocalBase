// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * As much of IndexedDB as the pages' scripts use, in memory. Like the browser's: a transaction ends
 * once nothing is asked of it, one that writes has the database to itself, one that is aborted leaves
 * nothing behind, and what is stored is a copy.
 */

type Rows = Map<string, any>
interface Store {
  readonly rows: Rows
  readonly indexes: Set<string>
}
interface Kept {
  version: number
  stores: Map<string, Store>
  /** Settles when the last transaction that was asked for has ended. */
  last: Promise<unknown>
  readonly open: Set<Connection>
}
type Handler = ((event: any) => void) | undefined

class Request {
  result: any
  error: any
  transaction: Transaction | null = null
  onsuccess: Handler
  onerror: Handler
  onupgradeneeded: Handler
}

/** Lets everything that waits on promises run first, as between two events of a browser. */
const nextEvent = () => new Promise<void>((done) => setImmediate(done))

class Transaction {
  error: any = null
  oncomplete: Handler
  onabort: Handler
  private readonly asked: Array<{ readonly request: Request; readonly answer: () => void }> = []
  private state: "active" | "ended" = "active"
  private before = new Map<string, Rows>()

  constructor(
    private readonly database: FakeDatabases,
    private readonly kept: Kept,
    private readonly mode: string
  ) {}

  /** Its turn: what is kept now is what it goes back to if it is aborted. */
  begin() {
    this.before = new Map([...this.kept.stores].map(([name, { rows }]) => [name, new Map(rows)]))
    return this
  }

  ask(work: () => unknown, writes = false) {
    if (this.state === "ended") throw new DOMException("The transaction has ended.", "TransactionInactiveError")
    if (writes && this.mode === "readonly") throw new DOMException("Read only.", "ReadOnlyError")
    const request = new Request()
    const answer = () => {
      const problem = writes && this.database.refuse?.()
      if (problem) {
        request.error = problem
        request.onerror?.({ target: request })
        this.end(problem)
        return
      }
      request.result = structuredClone(work())
      request.onsuccess?.({ target: request })
    }
    this.asked.push({ request, answer })
    return request
  }

  async run() {
    for (;;) {
      await nextEvent()
      if (this.state === "ended") return
      const next = this.asked.shift()
      if (next === undefined) break
      next.answer()
    }
    this.state = "ended"
    this.oncomplete?.({})
  }

  private end(error: any) {
    this.state = "ended"
    this.error = error
    // In place: a transaction that waits its turn has these stores already.
    for (const [name, { rows }] of this.kept.stores) {
      const before = this.before.get(name)
      if (before === undefined) this.kept.stores.delete(name)
      rows.clear()
      for (const [key, row] of before ?? []) rows.set(key, row)
    }
    for (const { request } of this.asked) {
      request.error = new DOMException("The transaction was aborted.", "AbortError")
      request.onerror?.({ target: request })
    }
    this.onabort?.({})
  }

  abort() {
    if (this.state === "ended") throw new DOMException("The transaction has ended.", "InvalidStateError")
    this.end(null)
  }

  objectStore(name: string) {
    const store = this.kept.stores.get(name)
    if (store === undefined) throw new DOMException(`No store ${name}.`, "NotFoundError")
    const { rows } = store
    const matching = (key?: string) => [...rows.keys()].sort().filter((k) => key === undefined || k === key)
    return {
      get: (key: string) => this.ask(() => rows.get(key)),
      getKey: (key: string) => this.ask(() => (rows.has(key) ? key : undefined)),
      getAll: (key?: string) => this.ask(() => matching(key).map((k) => rows.get(k))),
      getAllKeys: (key?: string) => this.ask(() => matching(key)),
      put: (row: any) => {
        const copy = structuredClone(row)
        return this.ask(() => void rows.set(copy.id, copy), true)
      },
      delete: (key: string) => this.ask(() => void rows.delete(key), true),
      clear: () => this.ask(() => rows.clear(), true),
      createIndex: (index: string) => store.indexes.add(index),
      index: (field: string) => {
        if (!store.indexes.has(field)) throw new DOMException(`No index ${field}.`, "NotFoundError")
        const having = (key: string) => [...rows.values()].filter((row) => row[field] === key)
        return {
          getAll: (key: string) => this.ask(() => having(key)),
          getAllKeys: (key: string) => this.ask(() => having(key).map((row) => row.id))
        }
      }
    }
  }
}

class Connection {
  onversionchange: Handler
  onclose: Handler
  upgrade: Transaction | undefined
  private closed = false

  constructor(
    private readonly database: FakeDatabases,
    private readonly kept: Kept
  ) {
    kept.open.add(this)
  }

  createObjectStore(name: string) {
    this.kept.stores.set(name, { rows: new Map(), indexes: new Set() })
    return this.upgrade!.objectStore(name)
  }

  transaction(_stores: ReadonlyArray<string>, mode: string) {
    if (this.closed) throw new DOMException("The database connection is closing.", "InvalidStateError")
    // It is made at once, and runs when it is its turn.
    const transaction = new Transaction(this.database, this.kept, mode)
    this.kept.last = this.kept.last.then(() => {
      if (mode === "readwrite") this.database.meanwhile?.()
      return transaction.begin().run()
    })
    return transaction
  }

  close() {
    this.closed = true
    this.kept.open.delete(this)
  }
}

export class FakeDatabases {
  /** Gives the error the next write is to fail with, if any. */
  refuse: (() => Error | undefined) | undefined
  /** Called when a transaction that writes begins, before its work: what another tab did just then. */
  meanwhile: (() => void) | undefined
  /** An error every open fails with, while it is set. */
  shut: Error | undefined
  private readonly databases = new Map<string, Kept>()
  /** Settles when the last open that was asked for has been answered: they go one after another. */
  private opened: Promise<void> = Promise.resolve()

  open(name: string, version = 1) {
    const request = new Request()
    this.opened = this.opened.then(() => this.answer(request, name, version))
    return request
  }

  private async answer(request: Request, name: string, version: number) {
    await nextEvent()
    if (this.shut !== undefined) {
      request.error = this.shut
      request.onerror?.({})
      return
    }
    const kept = this.databases.get(name) ?? { version: 0, stores: new Map(), last: Promise.resolve(), open: new Set() }
    await kept.last
    const oldVersion = kept.version
    if (oldVersion < version) for (const other of kept.open) other.onversionchange?.({})
    const connection = new Connection(this, kept)
    request.result = connection
    if (oldVersion < version) {
      request.transaction = connection.upgrade = new Transaction(this, kept, "versionchange").begin()
      let aborted = false
      request.transaction.onabort = () => (aborted = true)
      this.databases.set(name, kept)
      kept.version = version
      request.onupgradeneeded?.({ oldVersion, target: request })
      await request.transaction.run()
      if (aborted) {
        kept.version = oldVersion
        if (!oldVersion) this.databases.delete(name)
        request.error = new DOMException("The upgrade was aborted.", "AbortError")
        request.onerror?.({})
        return
      }
    }
    request.onsuccess?.({ target: request })
  }

  has(name: string) {
    return this.databases.has(name)
  }

  /** What a store holds, by id. */
  rows(name: string, store: string): Rows {
    return this.databases.get(name)?.stores.get(store)?.rows ?? new Map()
  }

  /** Puts a row in as another version of the page would have. */
  put(name: string, store: string, row: { readonly id: string }) {
    this.rows(name, store).set(row.id, row)
  }

  /** Closes every connection, as a browser does when it needs to. Not every one tells the page. */
  drop(told = false) {
    for (const { open } of this.databases.values())
      for (const connection of [...open]) {
        connection.close()
        if (told) connection.onclose?.({})
      }
  }
}
