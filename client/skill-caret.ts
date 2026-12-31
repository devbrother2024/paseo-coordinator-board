export function caretRect(input: HTMLTextAreaElement) {
  const style = getComputedStyle(input), bounds = input.getBoundingClientRect();
  const mirror = document.createElement("div");
  for (const key of ["fontFamily","fontSize","fontWeight","fontStyle","lineHeight","letterSpacing","wordSpacing","paddingTop","paddingRight","paddingBottom","paddingLeft","borderTopWidth","borderRightWidth","borderBottomWidth","borderLeftWidth","boxSizing","textAlign","direction","tabSize"] as const) mirror.style[key] = style[key];
  Object.assign(mirror.style,{position:"fixed",visibility:"hidden",pointerEvents:"none",whiteSpace:"pre-wrap",overflowWrap:"break-word",borderStyle:"solid",width:`${input.clientWidth + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)}px`,left:`${bounds.left}px`,top:`${bounds.top}px`});
  const at = input.selectionEnd ?? input.value.length;
  mirror.textContent = input.value.slice(0,at);
  const marker = document.createElement("span"); marker.textContent = "\u200b"; mirror.append(marker,document.createTextNode(input.value.slice(at))); document.body.append(mirror);
  try { const r=marker.getBoundingClientRect(); return {left:r.left-input.scrollLeft,top:r.top-input.scrollTop,bottom:r.bottom-input.scrollTop}; } finally { mirror.remove(); }
}
