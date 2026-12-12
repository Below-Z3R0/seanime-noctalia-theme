// Simulates the Seanime plugin runtime closely enough to catch the mistakes
// that a plain "does it compile" check misses:
//   - the source is evaluated in the loader runtime (RunString)
//   - init() is called there as well (RunString("init();"))
//   - the callback registered with $ui.register is re-evaluated and invoked in
//     a second, isolated uiVM, because Seanime runs it in a separate runtime
//   - the ready hooks are actually invoked, so an undefined callback name is a
//     failure instead of a silently ignored setup step
//
// Usage: bun plugins/noctalia-theme/test/simulate-runtime.ts plugins/noctalia-theme/code.ts
import vm from "node:vm"

const sourcePath = process.argv[2]
if (!sourcePath) {
    console.error("usage: bun simulate-runtime.ts <path-to-code.ts>")
    process.exit(2)
}

const payload = await Bun.file(sourcePath).text()
const transpiler = new Bun.Transpiler({
    loader: "ts",
    target: "es2018",
    minifyWhitespace: true,
    minifySyntax: true,
})
const js = transpiler.transformSync(payload)

let failures = 0
function check(label: string, ok: boolean, detail = "") {
    if (ok) {
        console.log(`ok   - ${label}`)
        return
    }
    failures++
    console.error(`FAIL - ${label}${detail ? `: ${detail}` : ""}`)
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 20))

// ---------------------------------------------------------------------------
// Loader runtime
// ---------------------------------------------------------------------------

let registered: any = null
const loader = vm.createContext({
    $ui: {
        register: (callback: any) => {
            registered = callback
        },
    },
})

try {
    vm.runInContext(js, loader)
    check("source evaluates in the loader runtime", true)
} catch (error) {
    check("source evaluates in the loader runtime", false, (error as Error).message)
    process.exit(1)
}

try {
    vm.runInContext("init();", loader)
    check("init() registers a callback", typeof registered === "function")
} catch (error) {
    check("init() registers a callback", false, (error as Error).message)
    process.exit(1)
}

// ---------------------------------------------------------------------------
// uiVM: a separate realm with no access to loader-scope variables
// ---------------------------------------------------------------------------

let paletteReads = 0
let styleId = 0
const styles: any[] = []
const storage = new Map<string, unknown>()
const timers: Array<{ fn: () => void; delay: number }> = []

let palette = `:root {
  --nt-primary: #4f8cff;
  --nt-primary-container: #244a80;
  --nt-surface: #101014;
  --nt-surface-container: #17171c;
  --nt-surface-container-high: #1d1d24;
  --nt-surface-container-low: #141419;
  --nt-on-surface: #e6e6ea;
  --nt-on-surface-variant: #b4b4c0;
  --nt-mode: dark;
}
`

const html = {
    // next-themes owns this class (ThemeProvider forcedTheme="dark"). The plugin
    // must never take it over: Tailwind's dark: variants hang off it.
    attributes: { class: "dark" } as Record<string, string>,
    getAttribute(name: string) {
        return this.attributes[name] ?? null
    },
    setAttribute(name: string, value: string) {
        this.attributes[name] = value
    },
}

const head = {
    children: [] as any[],
    append(child: any) {
        this.children.push(child)
    },
}

function makeElement(tag: string) {
    const element = {
        id: `sim-${++styleId}`,
        tag,
        text: "",
        attributes: {} as Record<string, string>,
        setAttribute(name: string, value: string) {
            this.attributes[name] = value
        },
        getAttribute(name: string) {
            return this.attributes[name] ?? null
        },
        setText(value: string) {
            this.text = value
        },
        async getText() {
            return this.text
        },
        setDataAttribute(name: string, value: string) {
            this.attributes[`data-${name}`] = value
        },
        remove() {
            this.text = ""
            const index = styles.indexOf(this)
            if (index >= 0) styles.splice(index, 1)
        },
        async append(child: any) {
            this.children = this.children || []
            this.children.push(child)
        },
    }
    styles.push(element)
    return element
}

const readyCallbacks: Array<() => void> = []
const mainTabCallbacks: Array<() => void> = []

const uiVM = vm.createContext({
    $storage: {
        get: (key: string) => storage.get(key),
        set: (key: string, value: unknown) => {
            storage.set(key, value)
        },
    },
    $os: {
        homeDir: () => "/home/seanime",
        readFile: (_path: string) => {
            paletteReads++
            return new TextEncoder().encode(palette)
        },
    },
    DOMElement: function () {},
})

let uiCallback: any
try {
    // Goja evaluates the callback in the uiVM. Re-evaluating its source here
    // reproduces that: a callback that closes over loader-scope names fails
    // now, instead of only in the real app.
    uiCallback = vm.runInContext(`(${registered.toString()})`, uiVM)
    check("callback is self-contained in the uiVM", typeof uiCallback === "function")
} catch (error) {
    check("callback is self-contained in the uiVM", false, (error as Error).message)
    process.exit(1)
}

const ctx = {
    state: (initial: unknown) => {
        let value = initial
        return {
            get: () => value,
            set: (next: unknown) => {
                value = next
            },
        }
    },
    fieldRef: (initial: string) => {
        const ref: any = {
            current: initial,
            setValue: (next: string) => {
                ref.current = next
            },
            onValueChange: () => {},
        }
        return ref
    },
    newTray: () => {
        throw new Error("tray unavailable in this runtime")
    },
    dom: {
        onReady: (callback: () => void) => {
            readyCallbacks.push(callback)
        },
        onMainTabReady: (callback: () => void) => {
            mainTabCallbacks.push(callback)
        },
        queryOne: async (selector: string) => {
            if (selector === "head") return head
            if (selector === "html") return html
            if (selector === '[data-noctalia="1"]') {
                return styles.find((element) => element.attributes["data-noctalia"] === "1") ?? null
            }
            return null
        },
        createElement: async (tag: string) => makeElement(tag),
        asElement: (id: string) => styles.find((element) => element.id === id) ?? null,
    },
    setTimeout: (fn: () => void) => {
        return fn
    },
    setInterval: (fn: () => void, delay: number) => {
        timers.push({ fn, delay })
        return () => {}
    },
    fetch: async () => ({ ok: false, status: 404, text: () => "" }),
}

try {
    uiCallback.call(uiVM, ctx)
    check("callback runs against the uiVM context", true)
} catch (error) {
    check("callback runs against the uiVM context", false, (error as Error).message)
    process.exit(1)
}

check("ctx.dom.onReady registered a callback", readyCallbacks.length === 1)
check("ctx.dom.onMainTabReady registered a callback", mainTabCallbacks.length === 1)
check(
    "polling interval is scheduled",
    timers.length === 1 && timers[0].delay === 2000,
    timers.length ? `delay=${timers[0].delay}` : "no interval",
)

// onReady fires once when the client is ready.
try {
    readyCallbacks[0]?.()
    await flush()
} catch (error) {
    check("onReady callback runs", false, (error as Error).message)
}

check("onReady reads the palette once", paletteReads === 1, `reads=${paletteReads}`)
check(
    "onReady injects a stylesheet",
    styles.some((element) => element.text.includes("--background: #101014 !important;")),
)
check(
    "onReady maps the palette's text colour",
    styles.some((element) => element.text.includes("--foreground: #e6e6ea !important;")),
)
check(
    "onReady leaves the root class to the app",
    html.attributes.class === "dark",
    `class=${JSON.stringify(html.attributes.class)}`,
)
check(
    "onReady reports the applied path",
    storage.get("noctaliaTheme.status") === "Applied · ~/.local/state/noctalia/seanime/palette.css",
    String(storage.get("noctaliaTheme.status")),
)

// onMainTabReady fires when a client reclaims the main tab. It must force a
// fresh read even though the palette itself did not change.
try {
    mainTabCallbacks[0]?.()
    await flush()
} catch (error) {
    check("onMainTabReady callback runs", false, (error as Error).message)
}

check("onMainTabReady reads the palette again", paletteReads === 2, `reads=${paletteReads}`)
check(
    "onMainTabReady leaves one stylesheet in the DOM",
    styles.filter((element) => element.attributes["data-noctalia"] === "1").length === 1,
    `styles=${styles.length}`,
)
check(
    "onMainTabReady reports the applied path",
    storage.get("noctaliaTheme.status") === "Applied · ~/.local/state/noctalia/seanime/palette.css",
    String(storage.get("noctaliaTheme.status")),
)

// A light palette repaints, but must not flip the root class: Seanime ships no
// light theme, next-themes pins `dark` (forcedTheme), and every `dark:` variant
// hangs off that class.
palette = `:root {
  --nt-primary: #8a5a44;
  --nt-primary-container: #f0d9cf;
  --nt-surface: #faf6f2;
  --nt-surface-container: #f1e9e3;
  --nt-surface-container-high: #eee3db;
  --nt-surface-container-low: #f6efea;
  --nt-on-surface: #2a2420;
  --nt-on-surface-variant: #6b5f57;
  --nt-mode: light;
}
`
timers[0]?.fn()
await flush()

check(
    "a light palette repaints the stylesheet",
    (styles[styles.length - 1]?.text ?? "").includes("--background: #faf6f2 !important;"),
    `styles=${styles.length}`,
)
check(
    "a light palette leaves the root class to the app",
    html.attributes.class === "dark",
    `class=${JSON.stringify(html.attributes.class)}`,
)

if (failures > 0) {
    console.error(`\n${failures} check(s) failed`)
    process.exit(1)
}

console.log("\nAll checks passed")
