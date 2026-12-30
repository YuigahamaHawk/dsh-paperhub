// Wide tables, formulae and code scroll locally, even in the narrow assistant panel.
export const markdownStyles = `
.dr-md-content{--md-accent:var(--dr-chat-accent,var(--dsw-alias-brand-primary));--md-shade:color-mix(in srgb,var(--dsw-alias-label-secondary) 7%,transparent);max-width:100%;min-width:0;line-height:1.72}
.dr-md-content :is(h1,h2,h3,h4,h5,h6){line-height:1.4;font-weight:650;text-wrap:pretty;margin:1.15em 0 .48em}
.dr-md-content h1{font-size:1.28em;letter-spacing:-.015em}
.dr-md-content h2{font-size:1.16em}
.dr-md-content h3{font-size:1.07em}
.dr-md-content :is(h4,h5,h6){font-size:1em}
.dr-md-content li+li{margin-top:.35em}
.dr-md-content li::marker{color:var(--md-accent);font-weight:600}
.dr-md-content blockquote{border-left-color:var(--md-accent);margin:.7em 0}
.dr-md-content .dr-md-citation{display:inline-block;margin:0 .14em;padding:0 .38em;border:0;border-radius:4px;background:color-mix(in srgb,var(--md-accent) 10%,transparent);color:var(--md-accent);font-family:inherit;font-size:.86em;font-weight:600;line-height:1.65;font-variant-numeric:tabular-nums;cursor:pointer;vertical-align:.04em;white-space:nowrap}
.dr-md-content .dr-md-citation:hover,.dr-md-content .dr-md-code-head button:hover{background:color-mix(in srgb,var(--md-accent) 18%,transparent);color:var(--dsw-alias-label-primary)}
.dr-md-content button:focus-visible{outline:2px solid var(--md-accent);outline-offset:2px}
.dr-md-content .dr-md-code,.dr-md-content .dr-md-table{max-width:100%;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;margin:.8em 0;font-size:.94em}
.dr-md-content .dr-md-table{overflow:auto}
.dr-md-content table{border-spacing:0;width:100%;font-variant-numeric:tabular-nums}
.dr-md-content :is(th,td){padding:6px 9px;vertical-align:top;min-width:5.5em;overflow-wrap:anywhere}
.dr-md-content th{font-weight:650;background:var(--md-shade)}
.dr-md-content td{border-top:1px solid var(--dsw-alias-border-l1)}
.dr-md-content tbody tr:hover{background:var(--md-shade)}
.dr-md-content .dr-md-code{overflow:hidden;background:var(--md-shade)}
.dr-md-content .dr-md-code-head{display:flex;align-items:center;justify-content:space-between;gap:5px;padding:3px 5px 3px 10px;font-size:11.5px;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l1)}
.dr-md-content .dr-md-code-head span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dr-md-content .dr-md-code-head button{display:inline-flex;align-items:center;gap:4px;padding:3px 6px;white-space:nowrap;cursor:pointer;background:transparent;color:inherit;border:0;border-radius:5px}
.dr-md-content .dr-md-code pre{margin:0;white-space:pre;tab-size:4;background:transparent;overflow:auto}
.dr-md-content .dr-md-code code{font-size:1em}
.dr-md-content .dr-md-equation,.dr-md-content .dr-md-inline-math{max-width:100%;overflow-x:auto;overflow-y:hidden;padding:.15em 0;font-family:math}
.dr-md-content .dr-md-equation{display:block;font-size:1.14em;margin:.65em 0}
.dr-md-content .dr-md-equation .katex{display:block;min-width:max-content;text-align:center}
.dr-md-content .dr-md-inline-math{display:inline-block;vertical-align:middle}
.dr-md.dr-md-content>:first-child{margin-top:0}
.dr-md.dr-md-content>:last-child,.dr-md-content blockquote>:last-child{margin-bottom:0}
`
