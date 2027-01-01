// 외부 리소스를 읽을 수 있는 스타일, 동작 속성 및 전역 배치 변경은 받지 않는다.
const properties = new Set(
  `
display visibility position inset insetInlineEnd insetInlineStart insetInline insetBlock top right bottom left zIndex boxSizing width minWidth maxWidth height minHeight maxHeight
aspectRatio overflow overflowX overflowY textOverflow overflowWrap wordBreak whiteSpace verticalAlign
flex flexGrow flexShrink flexBasis flexDirection flexWrap alignItems alignContent justifyContent justifyItems alignSelf justifySelf placeItems placeContent
gridTemplateColumns gridTemplateRows gridAutoRows gridAutoColumns gridAutoFlow gridColumn gridRow gridArea gap columnGap rowGap
background backgroundColor color opacity boxShadow textShadow textAlign font fontSize fontWeight fontFamily lineHeight fontStyle
letterSpacing textTransform textDecoration textDecorationLine textDecorationColor textIndent wordSpacing listStyleType
backdropFilter WebkitBackdropFilter filter perspective transform transformOrigin backgroundSize backgroundPosition backgroundRepeat backgroundImage maskImage
order isolation pointerEvents float flexFlow translate rotate scale grid WebkitLineClamp WebkitBoxOrient
objectFit objectPosition outline outlineOffset appearance accentColor borderCollapse borderSpacing tableLayout resize
`
    .trim()
    .split(/\s+/),
)
for (const side of [
  '',
  'Left',
  'Right',
  'Top',
  'Bottom',
  'Inline',
  'Block',
  'InlineStart',
  'InlineEnd',
  'BlockStart',
  'BlockEnd',
]) {
  for (const p of ['padding', 'margin']) properties.add(p + side)
  for (const part of ['', 'Color', 'Style', 'Width']) properties.add('border' + side + part)
}
for (const corner of ['', 'TopLeft', 'TopRight', 'BottomLeft', 'BottomRight'])
  properties.add('border' + corner + 'Radius')
const allowedFunctions = new Set([
  'color-mix',
  'blur',
  'saturate',
  'contrast',
  'brightness',
  'grayscale',
  'drop-shadow',
  'translate',
  'translatex',
  'translatey',
  'scale',
  'rotate',
  'rotatex',
  'rotatey',
  'rotatez',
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
// 스타일 변환과 최종 JSON 검사에 같은 허용 목록을 적용한다.
export function isSafeStyle(key, val) {
  if (
    typeof val !== 'string' ||
    !val.trim() ||
    val.length > 500 ||
    (!properties.has(key) && !(key === 'listStyle' && val === 'none'))
  )
    return false
  if (/[\\;{}@!\u0000-\u001f<>]|\/\*|url|image-set|expression|:|\/\//i.test(val)) return false
  if (key === 'visibility') return ['hidden','visible','collapse'].includes(val)
  if (key === 'position' && !['static', 'relative', 'absolute', 'sticky'].includes(val)) return false
  if (['backgroundImage', 'maskImage'].includes(key) && !/^(?:none$|(?:linear|radial)-gradient\()/i.test(val))
    return false
  return ![...val.matchAll(/([a-zA-Z-]+)\s*\(/g)].some((m) => !allowedFunctions.has(m[1].toLowerCase()))
}
export function checkPresentation(board) {
  for (const e of [...board.styles, ...board.elements]) {
    for (const style of [
      e.css,
      e.style,
      e.computed?.style,
      e.computed?.bodyStyle,
      e.computed?.before?.style,
      e.computed?.after?.style,
    ])
      for (const [key, val] of Object.entries(style || {})) {
        if (!isSafeStyle(key, val)) {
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
