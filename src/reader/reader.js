import { makeBook, NotFoundError, UnsupportedTypeError } from '../foliate-js/view.js'
import { Overlayer } from '../foliate-js/overlayer.js'
import { FootnoteHandler } from '../foliate-js/footnotes.js'
import { toPangoMarkup } from './markup.js'

const format = {}

const emit = x => globalThis.webkit.messageHandlers.viewer
    .postMessage(JSON.stringify(x))

const formatLanguageMap = x => {
    if (!x) return ''
    if (typeof x === 'string') return x
    const keys = Object.keys(x)
    return x[keys[0]]
}

const getSelectionRange = sel => {
    if (!sel.rangeCount) return
    const range = sel.getRangeAt(0)
    if (range.collapsed) return
    return range
}

const getLang = el => {
    const lang = el.lang || el?.getAttributeNS?.('http://www.w3.org/XML/1998/namespace', 'lang')
    if (lang) return lang
    if (el.parentElement) return getLang(el.parentElement)
}

const blobToBase64 = blob => new Promise(resolve => {
    const reader = new FileReader()
    reader.readAsDataURL(blob)
    reader.onloadend = () => resolve(reader.result.split(',')[1])
})

const embedImages = async doc => {
    for (const el of doc.querySelectorAll('img[src]')) {
        const res = await fetch(el.src)
        const blob = await res.blob()
        el.src = `data:${blob.type};base64,${await blobToBase64(blob)}`
    }
}

const getHTML = async range => {
    const fragment = range.cloneContents()
    await embedImages(fragment)
    return new XMLSerializer().serializeToString(fragment)
}

// Selection.toString() drops list markers, since they are generated
// content rather than text in the document. When a selection contains
// list items, build the plain text from the cloned fragment instead and
// put the markers back. Other selections keep the existing text.
const formatListNumber = (n, type) => {
    if (type === 'lower-alpha' || type === 'upper-alpha') {
        if (n <= 0) return String(n)
        let s = ''
        while (n > 0) {
            n--
            s = String.fromCharCode(97 + n % 26) + s
            n = Math.floor(n / 26)
        }
        return type === 'upper-alpha' ? s.toUpperCase() : s
    }
    if (type === 'lower-roman' || type === 'upper-roman') {
        if (n <= 0 || n >= 4000) return String(n)
        const table = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'],
            [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'],
            [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
        let s = ''
        for (const [value, numeral] of table)
            while (n >= value) {
                s += numeral
                n -= value
            }
        return type === 'upper-roman' ? s.toUpperCase() : s
    }
    if (type === 'decimal-leading-zero') {
        const s = String(Math.abs(n)).padStart(2, '0')
        return n < 0 ? `-${s}` : s
    }
    return String(n)
}

// EPUB chapters are XHTML, where tagName keeps the authored case and any
// namespace prefix (`li`, `x:li`) instead of HTML's upper-case form.
// Compare the lower-cased localName so both documents match.
const localTagName = node => node?.localName?.toLowerCase()
const listItemsIn = root => [...root.querySelectorAll('*')]
    .filter(el => localTagName(el) === 'li')

const NUMERIC_LIST_STYLES = new Set(['decimal', 'decimal-leading-zero',
    'lower-alpha', 'upper-alpha', 'lower-roman', 'upper-roman'])

const listMarker = li => {
    const style = li.ownerDocument.defaultView
        ?.getComputedStyle?.(li).listStyleType
        ?.replace('latin', 'alpha')
    if (style === 'none') return ''
    const parent = li.parentElement
    // The computed style is what is actually rendered, so it wins over
    // the list element and its type attribute: CSS decimal on an
    // <ol type=a> copies as numbers, disc on an <ol> as bullets. The
    // type attribute is only a fallback for when no computed style is
    // available, since engines map it to list-style-type themselves.
    let type
    if (NUMERIC_LIST_STYLES.has(style)) type = style
    else if (['disc', 'circle', 'square'].includes(style)) return '• '
    else if (localTagName(parent) !== 'ol') return '• '
    else type = { a: 'lower-alpha', A: 'upper-alpha', i: 'lower-roman',
        I: 'upper-roman' }[parent.getAttribute('type')] ?? 'decimal'
    const siblings = [...parent.children].filter(el => localTagName(el) === 'li')
    const reversed = parent.hasAttribute('reversed')
    const start = parseInt(parent.getAttribute('start'), 10)
    let counter = Number.isNaN(start)
        ? reversed ? siblings.length : 1
        : start
    for (const sibling of siblings) {
        const value = parseInt(sibling.getAttribute('value'), 10)
        if (!Number.isNaN(value)) counter = value
        if (sibling === li) break
        counter += reversed ? -1 : 1
    }
    return `${formatListNumber(counter, type)}. `
}

const BLOCK_ELEMENTS = new Set(['address', 'article', 'aside', 'blockquote',
    'div', 'dl', 'dt', 'dd', 'fieldset', 'figcaption', 'figure', 'footer',
    'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main',
    'nav', 'p', 'pre', 'section', 'table', 'tr'])

const getCopyText = (range, fallback) => {
    const doc = range.startContainer.ownerDocument
    const fragment = range.cloneContents()
    const common = range.commonAncestorContainer
    // cloneContents() omits ancestors of the common ancestor, so the
    // list items in the fragment are exactly the intersecting items
    // below it, in document order. Mapping markers over every
    // intersecting item instead would shift them whenever the
    // selection starts inside a nested list: the ancestor item's
    // (blank) marker would land on the first cloned item and each
    // following item would get its predecessor's number.
    const allItems = listItemsIn(doc)
    const items = allItems.filter(li =>
        range.intersectsNode(li) && li !== common && common.contains(li))
    if (items.length !== listItemsIn(fragment).length)
        return fallback
    const depthOf = li => {
        let depth = 0
        for (let el = li.parentElement; el; el = el.parentElement)
            if (localTagName(el) === 'ol' || localTagName(el) === 'ul') depth++
        return depth
    }
    // A marker belongs to the copy only if the start of its item is
    // selected. Comparing boundary points is not enough for that: a
    // range starting at offset 0 of an item's first text node sits
    // after the item's own start boundary, yet it is at the logical
    // beginning of the item. So check whether any non-whitespace
    // content of the item precedes the selection instead.
    const markerFor = li => {
        if (li.contains(range.startContainer)) {
            const prefix = doc.createRange()
            prefix.selectNodeContents(li)
            prefix.setEnd(range.startContainer, range.startOffset)
            if (/\S/.test(prefix.cloneContents().textContent)) return ''
        }
        return listMarker(li)
    }
    const markers = items.map(li =>
        ({ marker: markerFor(li), depth: depthOf(li) }))
    // Ancestor items are not in the fragment, but one whose content
    // the selection starts at the very beginning of (for example a
    // selection of a single item's text, or of an item together with
    // its nested list) still contributes its marker.
    const ancestors = allItems
        .filter(li => li.contains(range.startContainer) && !items.includes(li))
        .map(li => ({ marker: markerFor(li), depth: depthOf(li) }))
        .filter(({ marker }) => marker)
    if (!markers.length && !ancestors.length) return fallback
    let out = ancestors
        .map(({ marker, depth }) =>
            '  '.repeat(Math.max(depth - 1, 0)) + marker)
        .join('\n')
    let itemIndex = 0
    // True while the current line holds only a marker (and its indent),
    // so a block first child such as <li><p>Alpha</p></li> keeps its
    // text on the marker's line instead of starting a new one. <pre>
    // and tables still start below the marker, since their first line
    // has its own layout. Ancestor markers seed this the same way.
    let markerPending = ancestors.length > 0
    // Where <pre> text landed in the output, so the edge trim below
    // can tell blank lines that are <pre> content from the newlines
    // added around blocks.
    let firstPreStart = null
    let lastPreEnd = null
    const newline = inPre => {
        if (!out || out.endsWith('\n')) return
        // Drop spaces the source formatting left at the end of a line,
        // but never inside <pre>, where they are content. Non-breaking
        // spaces are content everywhere and are kept.
        if (!inPre) out = out.replace(/ +$/, '')
        out += '\n'
    }
    const walk = (node, inPre) => {
        if (node.nodeType === Node.TEXT_NODE) {
            if (inPre) {
                if (firstPreStart === null) firstPreStart = out.length
                out += node.nodeValue
                lastPreEnd = out.length
            } else {
                // Collapse ASCII whitespace only, as rendering does;
                // \s would also eat non-breaking spaces.
                let text = node.nodeValue.replace(/[ \t\r\n\f]+/g, ' ')
                if (!out || out.endsWith('\n') || out.endsWith(' '))
                    text = text.replace(/^ +/, '')
                out += text
            }
            if (/\S/.test(node.nodeValue)) markerPending = false
            return
        }
        if (node.nodeType !== Node.ELEMENT_NODE
            && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return
        const tag = localTagName(node)
        if (tag === 'script' || tag === 'style') return
        if (tag === 'br') {
            out += '\n'
            markerPending = false
            return
        }
        if (tag === 'li') {
            const { marker, depth } = markers[itemIndex++]
            newline(inPre)
            out += '  '.repeat(Math.max(depth - 1, 0)) + marker
            markerPending = true
            for (const child of node.childNodes) walk(child, inPre)
            newline(inPre)
            return
        }
        const block = BLOCK_ELEMENTS.has(tag)
        const childPre = inPre || tag === 'pre'
        if (block && !(markerPending && tag !== 'pre' && tag !== 'table'))
            newline(inPre)
        // A block that started below the marker, or any block inside
        // <pre>, ends the marker's line for what follows. A block that
        // stayed on the marker's line and held no text (an empty first
        // paragraph) does not, so the next block still joins it.
        if (tag === 'pre' || tag === 'table') markerPending = false
        for (const child of node.childNodes) walk(child, childPre)
        if (tag === 'td' || tag === 'th') out += '\t'
        if (block && !markerPending) newline(childPre)
    }
    walk(fragment, false)
    // Trim only the newlines added around blocks from the edges.
    // Blank lines at the edge of a <pre> are content and stay: the
    // leading trim stops where the first <pre> text begins, and the
    // trailing trim stops where the last <pre> text ends.
    const lead = out.match(/^\n+/)?.[0].length ?? 0
    const trail = out.match(/\n+$/)?.[0].length ?? 0
    const start = Math.min(lead, firstPreStart ?? lead)
    const end = Math.max(out.length - trail, lastPreEnd ?? out.length - trail)
    return out.slice(start, end) || fallback
}

const getCSS = ({
    lineHeight, justify, hyphenate, invert, theme, overrideFont, userStylesheet,
    mediaActiveClass,
}) => [`
    @namespace epub "http://www.idpf.org/2007/ops";
    @media print {
        html {
            column-width: auto !important;
            height: auto !important;
            width: auto !important;
        }
    }
    @media screen {
        html {
            color-scheme: ${invert ? 'only light' : 'light dark'};
            color: ${theme.light.fg};
        }
        a:any-link {
            color: ${theme.light.link};
            text-decoration-color: light-dark(
                color-mix(in srgb, currentColor 20%, transparent),
                color-mix(in srgb, currentColor 40%, transparent));
            text-underline-offset: .1em;
            &:hover {
                text-decoration-color: unset;
            }
        }
        @media (prefers-color-scheme: dark) {
            html {
                color: ${invert ? theme.inverted.fg : theme.dark.fg};
                ${invert ? '-webkit-font-smoothing: antialiased;' : ''}
            }
            a:any-link {
                color: ${invert ? theme.inverted.link : theme.dark.link};
            }
        }
        aside[epub|type~="footnote"] {
            display: none;
        }
    }
    html {
        line-height: ${lineHeight};
        hanging-punctuation: allow-end last;
        orphans: 2;
        widows: 2;
    }
    [align="left"] { text-align: left; }
    [align="right"] { text-align: right; }
    [align="center"] { text-align: center; }
    [align="justify"] { text-align: justify; }
    :is(hgroup, header) p {
        text-align: unset;
        hyphens: unset;
    }
    h1, h2, h3, h4, h5, h6, hgroup, th {
        text-wrap: balance;
    }
    pre {
        white-space: pre-wrap !important;
        tab-size: 2;
    }
`, `
    @media screen and (prefers-color-scheme: light) {
        ${theme.light.bg !== '#ffffff' ? `
        html, body {
            color: ${theme.light.fg} !important;
            background: none !important;
        }
        body * {
            color: inherit !important;
            border-color: currentColor !important;
            background-color: ${theme.light.bg} !important;
        }
        a:any-link {
            color: ${theme.light.link} !important;
        }
        svg, img {
            background-color: transparent !important;
            mix-blend-mode: multiply;
        }
        .${CSS.escape(mediaActiveClass)}, .${CSS.escape(mediaActiveClass)} * {
            color: ${theme.light.fg} !important;
            background: color-mix(in hsl, ${theme.light.fg}, #fff 50%) !important;
            background: color-mix(in hsl, ${theme.light.fg}, ${theme.light.bg} 85%) !important;
        }` : ''}
    }
    @media screen and (prefers-color-scheme: dark) {
        ${invert ? '' : `
        html, body {
            color: ${theme.dark.fg} !important;
            background: none !important;
        }
        body * {
            color: inherit !important;
            border-color: currentColor !important;
            background-color: ${theme.dark.bg} !important;
        }
        a:any-link {
            color: ${theme.dark.link} !important;
        }
        .${CSS.escape(mediaActiveClass)}, .${CSS.escape(mediaActiveClass)} * {
            color: ${theme.dark.fg} !important;
            background: color-mix(in hsl, ${theme.dark.fg}, #000 50%) !important;
            background: color-mix(in hsl, ${theme.dark.fg}, ${theme.dark.bg} 75%) !important;
        }`}
    }
    p, li, blockquote, dd {
        line-height: ${lineHeight};
        text-align: ${justify ? 'justify' : 'start'};
        hyphens: ${hyphenate ? 'auto' : 'none'};
    }
    ${overrideFont ? '* { font-family: revert !important }' : ''}
` + userStylesheet]

const frameRect = (frame, rect, sx = 1, sy = 1) => {
    const left = sx * rect.left + frame.left
    const right = sx * rect.right + frame.left
    const top = sy * rect.top + frame.top
    const bottom = sy * rect.bottom + frame.top
    return { left, right, top, bottom }
}

const pointIsInView = ({ x, y }) =>
    x > 0 && y > 0 && x < window.innerWidth && y < window.innerHeight

const getPosition = target => {
    // TODO: vertical text
    const frameElement = (target.getRootNode?.() ?? target?.endContainer?.getRootNode?.())
        ?.defaultView?.frameElement

    const transform = frameElement ? getComputedStyle(frameElement).transform : ''
    const match = transform.match(/matrix\((.+)\)/)
    const [sx, , , sy] = match?.[1]?.split(/\s*,\s*/)?.map(x => parseFloat(x)) ?? []

    const frame = frameElement?.getBoundingClientRect() ?? { top: 0, left: 0 }
    const rects = Array.from(target.getClientRects())
    const first = frameRect(frame, rects[0], sx, sy)
    const last = frameRect(frame, rects.at(-1), sx, sy)
    const start = {
        point: { x: (first.left + first.right) / 2, y: first.top },
        dir: 'up',
    }
    const end = {
        point: { x: (last.left + last.right) / 2, y: last.bottom },
        dir: 'down',
    }
    const startInView = pointIsInView(start.point)
    const endInView = pointIsInView(end.point)
    if (!startInView && !endInView) return { point: { x: 0, y: 0 } }
    if (!startInView) return end
    if (!endInView) return start
    return start.point.y > window.innerHeight - end.point.y ? start : end
}

const footnoteDialog = document.getElementById('footnote-dialog')
footnoteDialog.addEventListener('close', () => {
    emit({ type: 'dialog-close' })
    const view = footnoteDialog.querySelector('foliate-view')
    view.close()
    view.remove()
    if (footnoteDialog.returnValue === 'go')
        globalThis.reader.view.goTo(footnoteDialog.querySelector('[name="href"]').value)
    footnoteDialog.returnValue = null
})
footnoteDialog.addEventListener('click', e =>
    e.target === footnoteDialog ? footnoteDialog.close() : null)

class Reader {
    #footnoteHandler = new FootnoteHandler()
    style = {
        spacing: 1.4,
        justify: true,
        hyphenate: true,
        invert: false,
    }
    constructor(book) {
        this.book = book
        if (book.metadata?.description)
            book.metadata.description = toPangoMarkup(book.metadata.description)
        this.pageTotal = book.pageList
            ?.findLast(x => !isNaN(parseInt(x.label)))?.label
        this.style.mediaActiveClass = book.media?.activeClass

        this.book.transformTarget?.addEventListener('data', ({ detail }) => {
            detail.data = Promise.resolve(detail.data).catch(e => {
                console.error(new Error(`Failed to load ${detail.name}`, { cause: e }))
                return ''
            })
        })

        this.#footnoteHandler.addEventListener('before-render', e => {
            const { view } = e.detail
            view.addEventListener('link', e => {
                e.preventDefault()
                const { href } = e.detail
                this.view.goTo(href)
                footnoteDialog.close()
            })
            view.addEventListener('external-link', e => {
                e.preventDefault()
                emit({ type: 'external-link', ...e.detail })
            })
            footnoteDialog.querySelector('main').replaceChildren(view)

            const { renderer } = view
            renderer.setAttribute('flow', 'scrolled')
            renderer.setAttribute('margin', '12px')
            renderer.setAttribute('gap', '5%')
            renderer.setStyles(getCSS(this.style))
        })
        this.#footnoteHandler.addEventListener('render', e => {
            const { href, hidden, type } = e.detail

            footnoteDialog.querySelector('[name="href"]').value = href
            footnoteDialog.querySelector('[value="go"]').style.display =
                hidden ? 'none' : 'block'

            const { uiText } = globalThis
            footnoteDialog.querySelector('header').innerText =
                uiText.references[type] ?? uiText.references.footnote
            footnoteDialog.querySelector('[value="go"]').innerText =
                uiText.references[type + '-go'] ?? uiText.references['footnote-go']

            footnoteDialog.showModal()
            emit({ type: 'dialog-open' })
        })
    }
    async init() {
        this.view = document.createElement('foliate-view')
        this.#handleEvents()
        await this.view.open(this.book)
        document.body.append(this.view)
        this.sectionFractions = this.view.getSectionFractions()
    }
    setAppearance({ style, layout, autohideCursor }) {
        Object.assign(this.style, style)
        const { theme } = style
        const $style = document.documentElement.style
        $style.setProperty('--light-bg', theme.light.bg)
        $style.setProperty('--light-fg', theme.light.fg)
        $style.setProperty('--dark-bg', theme.dark.bg)
        $style.setProperty('--dark-fg', theme.dark.fg)
        const renderer = this.view?.renderer
        if (renderer) {
            renderer.setAttribute('flow', layout.flow)
            renderer.setAttribute('gap', layout.gap * 100 + '%')
            renderer.setAttribute('max-inline-size', layout.maxInlineSize + 'px')
            renderer.setAttribute('max-block-size', layout.maxBlockSize + 'px')
            renderer.setAttribute('max-column-count', layout.maxColumnCount)
            if (layout.animated) renderer.setAttribute('animated', '')
            else renderer.removeAttribute('animated')
            renderer.setStyles?.(getCSS(this.style))
        }
        document.body.classList.toggle('invert', this.style.invert)
        if (autohideCursor) this.view?.setAttribute('autohide-cursor', '')
        else this.view?.removeAttribute('autohide-cursor')
    }
    #handleEvents() {
        this.view.addEventListener('relocate', e => {
            const { heads, feet } = this.view.renderer
            if (heads) {
                const { tocItem } = e.detail
                heads.at(-1).innerText = tocItem?.label ?? ''
                if (heads.length > 1)
                    heads[0].innerText = formatLanguageMap(this.book.metadata.title)
            }
            if (feet) {
                const { pageItem, location: { current, next, total } } = e.detail
                if (pageItem) {
                    // only show page number at the end
                    // because we only have visible range for the spread,
                    // not each column
                    feet.at(-1).innerText = format.page(pageItem.label, this.pageTotal)
                    if (feet.length > 1)
                        feet[0].innerText = format.loc(current + 1, total)
                }
                else {
                    feet[0].innerText = format.loc(current + 1, total)
                    if (feet.length > 1) {
                        const r = 1 - 1 / feet.length
                        const end = Math.floor((1 - r) * current + r * next)
                        feet.at(-1).innerText = format.loc(end + 1, total)
                    }
                }
            }
            emit({ type: 'relocate', ...e.detail })
        })
        this.view.addEventListener('create-overlay', e =>
            emit({ type: 'create-overlay', ...e.detail }))
        this.view.addEventListener('show-annotation', e => {
            const { value, index, range } = e.detail
            const pos = getPosition(range)
            this.#showAnnotation({ index, range, value, pos })
        })
        this.view.addEventListener('draw-annotation', e => {
            const { draw, annotation, doc, range } = e.detail
            const { color } = annotation
            if (['underline', 'squiggly', 'strikethrough'].includes(color)) {
                const { defaultView } = doc
                const node = range.startContainer
                const el = node.nodeType === 1 ? node : node.parentElement
                const { writingMode } = defaultView.getComputedStyle(el)
                draw(Overlayer[color], { writingMode })
            }
            else draw(Overlayer.highlight, { color })
        })
        this.view.addEventListener('external-link', e => {
            e.preventDefault()
            emit({ type: 'external-link', ...e.detail })
        })
        this.view.addEventListener('link', e =>
            this.#footnoteHandler.handle(this.book, e)?.catch(err => {
                console.warn(err)
                this.view.goTo(e.detail.href)
            }))
        this.view.addEventListener('load', e => this.#onLoad(e))
        this.view.history.addEventListener('index-change', e => {
            const { canGoBack, canGoForward } = e.target
            emit({ type: 'history-index-change', canGoBack, canGoForward })
        })
    }
    #onLoad(e) {
        const { doc, index } = e.detail
        for (const img of doc.querySelectorAll('img'))
            img.addEventListener('dblclick', () => fetch(img.src)
                .then(res => res.blob())
                .then(blob => Promise.all([blobToBase64(blob), blob.type]))
                .then(([base64, mimetype]) =>
                    emit({ type: 'show-image', base64, mimetype }))
                .catch(e => console.error(e)))

        doc.addEventListener('pointerup', () => {
            const sel = doc.getSelection()
            const range = getSelectionRange(sel)
            if (!range) return
            // prevent click event
            doc.addEventListener('click', e => e.stopPropagation(), { capture: true, once: true })
            const pos = getPosition(range)
            const value = this.view.getCFI(index, range)
            const lang = getLang(range.commonAncestorContainer)
            const text = sel.toString()
            this.#showSelection({ index, range, lang, value, pos, text })
        })
    }
    #showAnnotation({ index, range, value, pos }) {
        globalThis.showSelection({ type: 'annotation', value, pos })
            .then(action => {
                if (action === 'select')
                    this.#showSelection({ index, range, value, pos })
            })
    }
    #showSelection({ index, range, lang, value, pos, text }) {
        if (!text) {
            const sel = range.startContainer.ownerDocument.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
            text = sel.toString()
        }
        const content = range.toString()
        globalThis.showSelection({ type: 'selection', text, content, lang, value, pos }).then(action => {
            switch (action) {
                case 'copy': getHTML(range).then(html =>
                    emit({ type: 'selection', action,
                        text: getCopyText(range, text), html }))
                    break
                case 'copy-citation':
                    emit({ type: 'selection', action, text, value,
                        ...this.view.getProgressOf(index, range) })
                    break
                case 'highlight':
                    this.#showAnnotation({ index, range, value, pos })
                    break
                case 'print':
                    this.printRange(range.startContainer.ownerDocument, range)
                    break
                case 'speak-from-here':
                    this.view.initTTS().then(() => emit({
                        type: 'selection', action,
                        ssml: this.view.tts.from(range),
                    }))
                    break
            }
        })
    }
    printRange(doc, range) {
        const iframe = document.createElement('iframe')
        // NOTE: it needs `allow-scripts` to remove the frame after printing
        // and `allow-modals` to show the print dialog
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-modals')
        const css = getCSS(this.style)
        iframe.addEventListener('load', () => {
            const doc = iframe.contentDocument

            const beforeStyle = doc.createElement('style')
            beforeStyle.textContent = css[0]
            doc.head.prepend(beforeStyle)

            const afterStyle = doc.createElement('style')
            afterStyle.textContent = css[1]
            doc.head.append(afterStyle)

            if (range) {
                const frag = range.cloneContents()
                doc.body.replaceChildren()
                doc.body.appendChild(frag)
            }
            iframe.contentWindow.addEventListener('afterprint', () =>
                iframe.remove())
            iframe.contentWindow.print()
        }, { once: true })

        iframe.src = doc.defaultView.frameElement.src
        iframe.style.display = 'none'
        document.body.append(iframe)
    }
    print() {
        this.printRange(this.view.renderer.getContents()[0]?.doc)
    }
    async getCover() {
        try {
            const blob = await this.book.getCover?.()
            return blob ? blobToBase64(blob) : null
        } catch (e) {
            console.warn(e)
            console.warn('Failed to load cover')
            return null
        }
    }

    // wrap these renderer methods
    // because `FoliateWebView.exec()` can only pass one argument
    scrollBy([x, y]) {
        return this.view.renderer.scrollBy?.(x, y)
    }
    snap([x, y]) {
        return this.view.renderer.snap?.(x, y)
    }
}

globalThis.visualViewport.addEventListener('resize', () =>
    emit({ type: 'pinch-zoom', scale: globalThis.visualViewport.scale }))

const printf = (str, args) => {
    for (const arg of args) str = str.replace('%s', arg)
    return str
}

const open = async (file, Reader) => {
    try {
        const book = await makeBook(file)
        const reader = new Reader(book)
        globalThis.reader = reader
        await reader.init()
        emit({ type: 'book-ready', book, reader })
    }
    catch (e) {
        if (e instanceof NotFoundError)
            emit({ type: 'book-error', id: 'not-found' })
        else if (e instanceof UnsupportedTypeError)
            emit({ type: 'book-error', id: 'unsupported-type' })
        else throw e
    }
}

globalThis.loadFile = () => document.getElementById('file-input').click()

globalThis.init = ({ uiText }) => {
    globalThis.uiText = uiText

    format.loc = (a, b) => printf(uiText.loc, [a, b])
    format.page = (a, b) => b
        ? printf(uiText.page, [a, b])
        : printf(uiText.pageWithoutTotal, [a])

    footnoteDialog.querySelector('[value="close"]').innerText = uiText.close

    document.getElementById('file-input').onchange = e => open(e.target.files[0], Reader)
        .catch(({ message, stack }) => emit({ type: 'book-error', message, stack }))
    globalThis.loadFile()
}

globalThis.initImport = () => {
    const view = document.createElement('foliate-view')
    class Reader {
        constructor(book) {
            this.book = book
            if (book.metadata?.description)
                book.metadata.description = toPangoMarkup(book.metadata.description)
        }
        async init() {
            await view.open(this.book)
        }
        async getCover() {
            try {
                const blob = await this.book.getCover?.()
                return blob ? blobToBase64(blob) : null
            } catch (e) {
                console.warn(e)
                console.warn('Failed to load cover')
                return null
            }
        }
    }
    document.getElementById('file-input').onchange = e => open(e.target.files[0], Reader)
        .catch(({ message, stack }) => emit({ type: 'book-error', message, stack }))
}

emit({ type: 'ready' })
