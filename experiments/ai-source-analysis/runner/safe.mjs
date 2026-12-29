// 외부 리소스를 읽을 수 있는 스타일, 동작 속성 및 전역 배치 변경은 받지 않는다.
const properties = new Set(
  `
display position inset top right bottom left zIndex boxSizing width minWidth maxWidth height minHeight maxHeight
aspectRatio overflow overflowX overflowY textOverflow overflowWrap wordBreak whiteSpace verticalAlign
flex flexGrow flexShrink flexBasis flexDirection flexWrap alignItems alignContent justifyContent justifyItems alignSelf justifySelf placeItems placeContent
gridTemplateColumns gridTemplateRows gridAutoRows gridAutoColumns gridAutoFlow gridColumn gridRow gridArea gap columnGap rowGap
background backgroundColor color opacity boxShadow textShadow textAlign font fontSize fontWeight fontFamily lineHeight fontStyle
letterSpacing textTransform textDecoration textDecorationLine textDecorationColor textIndent wordSpacing listStyleType
objectFit objectPosition outline outlineOffset appearance accentColor borderCollapse borderSpacing tableLayout resize
`
    .trim()
    .split(/\s+/),
)
for (const side of ['', 'Left', 'Right', 'Top', 'Bottom', 'Inline', 'Block']) {
  for (const p of ['padding', 'margin']) properties.add(p + side)
  for (const part of ['', 'Color', 'Style', 'Width']) properties.add('border' + side + part)
}
for (const corner of ['', 'TopLeft', 'TopRight', 'BottomLeft', 'BottomRight'])
  properties.add('border' + corner + 'Radius')
const allowedFunctions = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'calc',
  'min',
  'max',
  'clamp',
  'repeat',
  'minmax',
  'fit-content',
  'oklch',
  'linear-gradient',
  'radial-gradient',
])
export function checkPresentation(board) {
  for (const e of [...board.styles, ...board.elements]) {
    for (const [key, val] of Object.entries(e.css ?? e.style ?? {})) {
      const calls = [...val.matchAll(/([a-zA-Z-]+)\s*\(/g)]
      if (
        (!properties.has(key) && !(key === 'listStyle' && val === 'none')) ||
        val.length > 500 ||
        /[\\;{}@!\u0000-\u001f]|\/\*|url|image-set|expression|:|\/\//i.test(val) ||
        calls.some((m) => !allowedFunctions.has(m[1])) ||
        (key === 'position' && !['static', 'relative', 'absolute', 'sticky'].includes(val))
      ) {
        throw Error('Unsafe or unsupported style ' + e.id + '.' + key)
      }
    }
    if (
      e.attrs?.type !== undefined &&
      !['button', 'text', 'search', 'checkbox', 'radio', 'email', 'number', 'password', 'date'].includes(
        e.attrs.type,
      )
    )
      throw Error('Unsupported input ' + e.id)
  }
}
