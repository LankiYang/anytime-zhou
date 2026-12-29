// Only numeric values enter markup. Use num() in native titles and input labels.
const format = new Intl.NumberFormat('en-US')
export const num = (n) => format.format(Number(n ?? 0))
export const coin = '<i class="ft-coin" aria-hidden="true"></i>'
export const currency = (n) => coin + num(n)
