import { describe, expect, it, vi } from 'vitest'

import { ExportMenu } from '../src/ExportMenu'

// Called as a plain function: its props are what the browser acts on, and this needs no DOM.
const menu = (disabled: boolean) => {
  const onExport = vi.fn()
  const { props } = ExportMenu({ disabled, onExport })
  return { props, onExport, pick: (value: string) => props.onChange!({ target: { value } } as never) }
}

describe('export menu', () => {
  it('exports the format picked, and nothing for the placeholder', () => {
    const { onExport, pick } = menu(false)
    pick('gedcom')
    pick('json')
    pick('')
    expect(onExport.mock.calls).toEqual([['gedcom'], ['json']])
  })

  it('stays on the placeholder, and is disabled when there is nothing to export', () => {
    expect(menu(false).props).toMatchObject({ value: '', disabled: false })
    expect(menu(true).props.disabled).toBe(true)
  })
})
