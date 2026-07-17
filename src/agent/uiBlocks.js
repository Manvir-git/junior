// uiBlocks — structured, interactive UI blocks Junior attaches to a chat message, so Manvir can TAP an
// answer instead of typing it in a specific format. Manvir: "when Junior asks something, use forms /
// textbox / dropdown / options in the chat — writing in the same format is complex for everyday tasks."
//
// A message's `blocks` array is rendered natively by the chat client (mobile.html renderBlocks) as real
// buttons / inputs / selects wired to the send path. Schema:
//   { type:'choice',  options:[{label,value}], multi?:false }          → tappable option buttons
//   { type:'form',    fields:[{name,label,type,placeholder,options?}], submit, format?, submitTo? } → inputs + submit
//   { type:'dropdown',name, options:[{label,value}], submit }          → a <select> + go
// submitTo: 'command' (default — sends text to the brain) | 'approval' (posts CVV/decision to /screen/approve, id required)
// format: a template like "{budget}, {qty} pieces" to assemble a form's fields into one text reply.

export const choice = (options, { multi = false } = {}) => ({
  type: 'choice', multi,
  options: options.map(o => (typeof o === 'string' ? { label: o, value: o } : { label: o.label, value: o.value ?? o.label })),
})

export const dropdown = (name, options, submit = 'OK') => ({
  type: 'dropdown', name, submit,
  options: options.map(o => (typeof o === 'string' ? { label: o, value: o } : o)),
})

export const form = (fields, { submit = 'Send', format = null, submitTo = 'command', id = null } = {}) => ({ type: 'form', fields, submit, format, submitTo, id })

// The CVV approval form — a masked CVV box + Approve/Deny that post the decision (and CVV) straight to the
// approval endpoint (NEVER into chat text, so the CVV is never logged).
export const cvvApproval = (id, { amount = '', merchant = '', last4 = '' } = {}) => ({
  type: 'form', submitTo: 'approval', id,
  title: `Pay ${amount}${merchant ? ` to ${merchant}` : ''}`,
  fields: [{ name: 'value', label: `CVV for card ••••${last4}`, type: 'password', placeholder: 'CVV', inputmode: 'numeric', maxlength: 4 }],
  submit: `Approve & Pay ${amount}`.trim(), deny: 'Not now',
})
