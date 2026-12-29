/**
 * A computed style with some of its values replaced. jsdom's own is read-only,
 * so neither it nor an object made from it takes an assignment.
 */
export function styleWith(style: CSSStyleDeclaration, values: Partial<CSSStyleDeclaration>): CSSStyleDeclaration {
  return new Proxy(style, {
    get(target, key) {
      if (key in values) return values[key as keyof CSSStyleDeclaration]
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
