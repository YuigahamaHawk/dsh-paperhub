import { inlineMathMarkup } from '../shared/inline-math.js'

// KaTeX emits upright <mi> for both names and symbols such as ∥ and ⊤.
// Only mark words in the reader's rendered copy. Keep the MathML text intact.
export function readerMathMarkup(latex) {
  return inlineMathMarkup(latex).replace(
    /<mi mathvariant="normal">(?=\p{L}+<\/mi>)/gu,
    '<mi class="dr-math-roman" mathvariant="normal">',
  )
}
