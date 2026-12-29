// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
/** Two people who sign in on one browser profile, and what is kept between them. */
import { Database } from "bun:sqlite"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PERMISSIONS as ALL_PERMISSIONS } from "../../../src/auth/auth.ts"
import { axeSource } from "../chrome.ts"
import type { Cli, Gateway } from "../gateway.ts"
import type { Lab } from "../lab.ts"
import { type SignIn, startSignIn } from "../signInProvider.ts"
import {
  click,
  fill,
  IS_SENDING,
  keepChats,
  need,
  type Outcome,
  replyIncludes,
  sendMessage,
  travel
} from "./journey.ts"
import type { Ledger } from "./ledger.ts"
import { PageChecks } from "./matrix.ts"
import { openBrowser, type Tab } from "./tab.ts"

const PERMISSIONS = ["inference:chat", "models:read"]

const configureSignIn =
  ({ issuer, origin }: SignIn) =>
  async (root: string, cli: Cli) => {
    const registration = { kind: "oidc", id: "idp", name: "Test Provider", issuer, clientId: "cid" }
    const provider = { kind: "direct", registrations: [{ ...registration, clientAuthentication: { kind: "none" } }] }
    const access = { provider, origin, permissions: PERMISSIONS }
    writeFileSync(join(root, "ui-access.json"), JSON.stringify(access), { mode: 0o600 })
    const role = (name: string, more: ReadonlyArray<string> = []) => ({
      name,
      description: name,
      permissions: [...PERMISSIONS, ...more]
    })
    const bind = (person: string, as: string) => ({ kind: "email", role: as, email: `${person}@example.com` })
    const policy = {
      roles: [role("member"), role("owner", ["access:read", "access:manage"])],
      bindings: [bind("carol", "owner"), bind("alice", "member"), bind("bob", "member")]
    }
    const policyFile = join(root, "..", "policy.json")
    writeFileSync(policyFile, JSON.stringify(policy))
    await cli("access", "policy", "apply", "--file", policyFile)
    // Only an invited person can have their access taken away.
    await cli("access", "users", "invite", "--email=alice@example.com", "--roles=member")
  }

const inPage = (text: string) => `document.body.textContent.includes(${JSON.stringify(text)})`
const PERSON = `document.documentElement.dataset.person`

export class People {
  constructor(
    readonly tab: Tab,
    private readonly provider: SignIn
  ) {}

  async signIn(person: string) {
    this.provider.person = person
    await this.tab.open("/app/login")
    if (await this.tab.evaluate(`location.pathname === "/app/login"`)) {
      await this.tab.evaluate(`document.querySelector("main a[href*='/app/login'], main a.btn, main button").click()`)
    }
    await this.tab.until(
      `${person} to be signed in`,
      `location.pathname !== "/app/login" && !!${PERSON} && !!document.querySelector("nav")`
    )
    await this.tab.settle()
  }

  /** Without this, a page that has lost its session signs the same person in again. */
  refuseSignIn() {
    this.provider.person = undefined
  }

  async signOut() {
    this.refuseSignIn()
    await this.tab.open("/app/settings")
    await this.tab.evaluate(click("[data-logout]"))
    await this.tab.until("the signed-out page", `!document.querySelector("[data-logout]")`)
    await this.tab.settle()
  }

  saveChats(on: boolean) {
    return keepChats(this.tab, on)
  }

  async say(text: string) {
    await this.tab.open("/app/chat?new=1")
    await sendMessage(this.tab, `fake:reply Yes, ${text}`)
    await this.tab.until("the reply", `(${replyIncludes(`Yes, ${text}`)}) && !(${IS_SENDING})`)
  }

  async listsChat(text: string) {
    await this.tab.open("/app/chat?new=1")
    await this.tab.evaluate(click("[data-open-drawer]"))
    await this.tab.until("the list of chats", `document.querySelector("#chat-drawer").open`)
    return (await this.tab.evaluate(
      `[...document.querySelectorAll("[data-conversations]")].some((list) => list.textContent.includes(${JSON.stringify(text)}))`
    )) as boolean
  }

  /** Goes back through this tab's history to every page of Chat, and calls look at each. */
  async backThroughChat(look: () => Promise<void>) {
    const { currentIndex, entries } = await this.tab.send("Page.getNavigationHistory")
    for (let i = currentIndex - 1; i >= 0; i--) {
      if (!/\/app\/chat/.test(entries[i].url)) continue
      await this.tab.send("Page.navigateToHistoryEntry", { entryId: entries[i].id })
      await this.tab.settle()
      await look()
    }
  }
}

interface Visit {
  readonly checks: PageChecks
  readonly root: string
}

const GLOBE = "[data-web-search]"
const SHEET = `document.querySelector("dialog[open]")`

const journeys: ReadonlyArray<{
  readonly name: string
  readonly run: (people: People, cli: Cli, visit: Visit) => Promise<void>
}> = [
  {
    name: "saved chats stay with the person who saved them",
    run: async (people) => {
      const { tab } = people
      await people.signIn("alice")
      const alice = await tab.evaluate(PERSON)
      need(!alice.includes("alice"), `the page's key for a person names them: ${alice}`)
      need((await people.saveChats(true)) === false, "saving chats starts on")
      await people.say("lake-from-alice")
      need(await tab.evaluate(`document.title.includes("lake-from-alice")`), "a saved chat does not name its tab")
      need(await people.listsChat("lake-from-alice"), "Alice's saved chat is not in the list")
      await people.signOut()

      await people.signIn("bob")
      need((await tab.evaluate(PERSON)) !== alice, "two people have one key")
      need(!(await people.listsChat("lake-from-alice")), "Bob's list has Alice's chat")
      need((await people.saveChats(true)) === false, "Alice's setting became Bob's")
      await people.say("barley-from-bob")
      await people.signOut()

      await people.signIn("alice")
      need(await people.listsChat("lake-from-alice"), "Alice's chat is gone")
      need(!(await people.listsChat("barley-from-bob")), "Alice's list has Bob's chat")
      await people.signOut()
    }
  },
  {
    name: "Back never shows the next person the last one's chat, and the browser's page cache never holds it",
    run: async (people) => {
      const { tab } = people
      const restored: Array<string> = []
      await tab.onReport("reportReturn", (text) => void restored.push(text))
      await tab.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `addEventListener("pageshow", ({ persisted }) => {
          if (persisted && document.body.textContent.includes("orchard-from-alice")) reportReturn(location.pathname);
        })`
      })
      await people.signIn("alice")
      await people.say("orchard-from-alice")
      const blanked = await tab.evaluate(`(() => {
        dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        return getComputedStyle(document.body).visibility === "hidden";
      })()`)
      need(blanked, "a page a browser restores from its cache is shown before it is fetched again")
      await tab.settle()
      restored.length = 0
      await people.signOut()
      let returns = 0
      const look = async () => {
        returns++
        need(!(await tab.evaluate(inPage("orchard-from-alice"))), "Back showed Alice's chat")
      }
      await people.backThroughChat(look)
      await people.signIn("bob")
      await people.backThroughChat(look)
      need(returns > 0, "Back never reached Chat, so nothing was proved")
      need(restored.length === 0, `the browser kept Alice's words in its page cache: ${restored.join(" ")}`)
      await people.signOut()
    }
  },
  {
    name: "a chat that is not saved, and words not sent, go when the person does",
    run: async (people) => {
      const { tab } = people
      await people.signIn("alice")
      await people.saveChats(false)
      need(!(await people.listsChat("lake-from-alice")), "turning saving off kept the saved chats")
      await people.say("tab-only-from-alice")
      need(await tab.evaluate(`document.title === "Chat · LocalBase"`), "an unsaved chat names its tab")
      await tab.evaluate(fill("#chat-input", "draft-from-alice"))
      await people.signOut()
      await people.signIn("bob")
      need(!(await people.listsChat("tab-only-from-alice")), "Bob's list has Alice's unsaved chat")
      await tab.open("/app/chat")
      need(!(await tab.evaluate(inPage("tab-only-from-alice"))), "Bob's Chat opened Alice's")
      need(
        await tab.evaluate(`document.querySelector("#chat-input").value === ""`),
        "Bob's message box has Alice's words"
      )
      await people.signOut()
    }
  },
  {
    name: "a lost session or access hides saved chats and does not delete them",
    run: async (people, cli) => {
      const { tab } = people
      await people.signIn("alice")
      await people.saveChats(true)
      await people.say("harvest-from-alice")
      const needHidden = async (after: string) => {
        people.refuseSignIn()
        await tab.open("/app/chat")
        need(!(await tab.evaluate(`!!document.querySelector("[data-messages]")`)), `after ${after}, Chat still opens`)
        need(!(await tab.evaluate(inPage("harvest-from-alice"))), `after ${after}, the page shows the chat`)
      }
      const needBack = async (after: string) => {
        await people.signIn("alice")
        need(await people.listsChat("harvest-from-alice"), `after ${after}, the saved chat is gone`)
      }
      await tab.send("Network.clearBrowserCookies")
      await cli("access", "users", "disable", "--email=alice@example.com")
      await needHidden("losing access")
      await cli("access", "users", "enable", "--email=alice@example.com")
      await needBack("getting access back")

      await tab.send("Network.clearBrowserCookies")
      await needHidden("losing the session")
      await needBack("signing in again")
      await people.signOut()
    }
  },
  {
    name: "saved chats can be cleared from this device",
    run: async (people) => {
      const { tab } = people
      await people.signIn("alice")
      await tab.open("/app/settings")
      await tab.evaluate(`(() => {
        const confirm = document.querySelector("[data-history-settings] details.confirm");
        confirm.open = true;
        confirm.querySelector("[data-history-clear]").click();
      })()`)
      await tab.until("the answer", `/cleared/.test(document.querySelector("[data-history-status]").textContent)`)
      need(!(await people.listsChat("harvest-from-alice")), "the chat is still listed")
      await people.signOut()
    }
  },
  {
    name: "the globe tells each person why they can't search, and one command on the computer fixes an old role",
    run: async (people, cli, { checks, root }) => {
      const { tab } = people
      const globe = async (name: string) => {
        await tab.open("/app/chat?new=1")
        await tab.evaluate(click(GLOBE))
        await tab.until("the sheet", `!!${SHEET}`)
        await checks.noteViolations(name, 390)
        await tab.capture(`${name.replaceAll(" ", "-")}-390`)
        return (await tab.evaluate(`${SHEET}.textContent`)) as string
      }
      const needSaid = async (name: string, ...parts: ReadonlyArray<string>) => {
        const said = await globe(name)
        for (const part of parts) need(said.includes(part), `${name}: the sheet says ${said}`)
      }
      await tab.setScreen(390)
      await people.signIn("alice")
      await needSaid(
        "search unset for a member",
        "isn’t set up on this LocalBase. Whoever runs this LocalBase can set it up."
      )
      need(!(await tab.evaluate(`!!${SHEET}.querySelector("a")`)), "a member is sent to a page they can't open")
      await people.signOut()

      // Carol's role, as a version from before the later permissions left it.
      const file = join(root, "..", "old-policy.json")
      const { policy } = JSON.parse(await cli("--json", "access", "policy", "show")).data
      const owner = policy.roles.find((r: { name: string }) => r.name === "owner")
      owner.permissions = [
        ...["chat", "embeddings", "image", "video", "speech", "transcription"].map((p) => `inference:${p}`),
        ...["models", "keys", "access"].flatMap((p) => [`${p}:read`, `${p}:manage`])
      ]
      writeFileSync(file, JSON.stringify(policy))
      await cli("access", "policy", "apply", "--file", file)
      const db = new Database(join(root, "local-base.db"))
      db.run("PRAGMA busy_timeout = 5000")
      db.run("DELETE FROM settings WHERE key = 'access.roles-known'")
      db.close()
      await people.signIn("carol")
      await needSaid(
        "search unset for an old owner",
        "Your role doesn’t let you set it up.",
        "local-base access policy grant <role> --permissions system:manage"
      )

      const said = await cli("configure", "--no-create-key", "--web-search", "http://127.0.0.1:9")
      need(said.includes("local-base access policy grant owner --permissions web:search"), `setup says ${said}`)
      await needSaid(
        "search denied for an old owner",
        "its role doesn’t have it.",
        "local-base access policy grant <role> --permissions web:search"
      )
      await tab.open("/app/admin?section=people")
      const newer = ALL_PERMISSIONS.filter((p) => !owner.permissions.includes(p)).length
      const at: number = await tab.evaluate(
        `[...document.querySelectorAll("[data-open-sheet^=role-]")].findIndex((b) => b.textContent.includes("lacks ${newer} newer"))`
      )
      need(at >= 0, "Admin doesn't say that the role lacks newer permissions")
      await tab.evaluate(click(`[data-open-sheet=role-${at}]`))
      await tab.until("the role", `!!${SHEET}`)
      const sheet: string = await tab.evaluate(`${SHEET}.textContent`)
      const command = "local-base access policy grant owner"
      need(sheet.includes(command), `the role's sheet has no command: ${sheet}`)
      need(await tab.evaluate(`document.documentElement.scrollWidth <= innerWidth`), "the role's sheet is too wide")
      await checks.noteViolations("role with newer permissions", 390)
      await tab.capture("role-with-newer-permissions-390")
      await tab.open("/app/settings")
      need(
        await tab.evaluate(`!!document.querySelector("#web-search code")?.textContent.includes("system:manage")`),
        "Settings doesn't say how to be let set search up"
      )

      await cli(...command.split(" ").slice(1))
      await needSaid("search ready for the owner", "Search the web in this chat")
      await people.signOut()
      await people.signIn("alice")
      await needSaid(
        "search denied for a member",
        "isn’t allowed for this account. Whoever runs this LocalBase can allow it."
      )
      await people.signOut()
    }
  }
]

/** Signs in through a provider of its own, so it needs its own gateway and Chrome. */
export const withPeople = async <A>(lab: Lab, use: (people: People, gateway: Gateway) => Promise<A>): Promise<A> => {
  const dir = join(lab.dir, "sign-in")
  mkdirSync(dir)
  const provider = await startSignIn(dir, lab.takePort)
  try {
    const gateway = await lab.startGateway("people", {
      env: { NODE_EXTRA_CA_CERTS: provider.certificate },
      withoutVideo: true,
      prepareRoot: configureSignIn(provider)
    })
    provider.gateway = gateway.base
    const devTools = await lab.startChrome("people", ["--ignore-certificate-errors"])
    const { openTab } = await openBrowser(devTools, provider.origin, lab.out)
    return await use(new People(await openTab(), provider), gateway)
  } finally {
    provider.stop()
  }
}

export const checkPeople = (lab: Lab, ledger: Ledger): Promise<ReadonlyArray<Outcome>> =>
  withPeople(lab, async (people, gateway) => {
    const outcomes: Array<Outcome> = []
    const checks = new PageChecks(people.tab, ledger, await axeSource(join(lab.dir, "axe-people")))
    for (const { name, run } of journeys) {
      outcomes.push(await travel(name, people.tab, () => run(people, gateway.cli, { checks, root: gateway.root })))
    }
    return outcomes
  })
