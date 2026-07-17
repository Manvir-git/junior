// Where is this number from? For unknown callers the ORIGIN is the clue the user gets —
// country, and for Indian mobiles the telecom circle (state/region) from the number series.
// Reference data only (like a currency table) — nothing personal, nothing installation-specific.

const COUNTRY = [
  // longest prefixes first
  ['+971', 'UAE'], ['+966', 'Saudi Arabia'], ['+974', 'Qatar'], ['+965', 'Kuwait'], ['+968', 'Oman'], ['+973', 'Bahrain'],
  ['+880', 'Bangladesh'], ['+977', 'Nepal'], ['+94', 'Sri Lanka'], ['+92', 'Pakistan'], ['+93', 'Afghanistan'],
  ['+44', 'UK'], ['+49', 'Germany'], ['+33', 'France'], ['+39', 'Italy'], ['+34', 'Spain'], ['+7', 'Russia/Kazakhstan'],
  ['+86', 'China'], ['+81', 'Japan'], ['+82', 'South Korea'], ['+65', 'Singapore'], ['+60', 'Malaysia'], ['+66', 'Thailand'],
  ['+61', 'Australia'], ['+64', 'New Zealand'], ['+27', 'South Africa'], ['+55', 'Brazil'], ['+52', 'Mexico'],
  ['+1', 'US/Canada'], ['+91', 'India'],
]

// Indian mobile series → telecom circle. Series allocation is per-prefix (first 4-5 digits of
// the 10-digit number). Curated common series — unknown series fall back to "India".
const IN_CIRCLE = [
  ['62801', 'Punjab'], ['6280', 'Punjab'], ['6283', 'Punjab'], ['6284', 'Punjab'],
  ['7009', 'Punjab'], ['7087', 'Punjab'], ['7508', 'Punjab'], ['7814', 'Punjab'], ['7889', 'Punjab'],
  ['8054', 'Punjab'], ['8146', 'Punjab'], ['8283', 'Punjab'], ['8360', 'Punjab'], ['8427', 'Punjab'],
  ['8437', 'Punjab'], ['8556', 'Punjab'], ['8568', 'Punjab'], ['8872', 'Punjab'], ['8968', 'Punjab'],
  ['9023', 'Punjab'], ['9041', 'Punjab'], ['9463', 'Punjab'], ['9464', 'Punjab'], ['9465', 'Punjab'],
  ['9478', 'Punjab'], ['9814', 'Punjab'], ['9815', 'Punjab'], ['9855', 'Punjab'], ['9876', 'Punjab'], ['9878', 'Punjab'],
  ['9888', 'Punjab'], ['9915', 'Punjab'],
  ['7011', 'Delhi NCR'], ['8130', 'Delhi NCR'], ['8447', 'Delhi NCR'], ['9811', 'Delhi NCR'], ['9871', 'Delhi NCR'], ['9958', 'Delhi NCR'],
  ['7042', 'Delhi NCR'], ['9013', 'Delhi NCR'],
  ['9820', 'Mumbai'], ['9819', 'Mumbai'], ['9833', 'Mumbai'], ['8080', 'Mumbai'],
  ['9840', 'Chennai'], ['9841', 'Chennai'],
  ['9830', 'Kolkata'], ['9831', 'Kolkata'],
  ['9845', 'Karnataka'], ['9886', 'Karnataka'], ['9900', 'Karnataka'],
  ['9848', 'Andhra/Telangana'], ['9885', 'Andhra/Telangana'],
  ['9825', 'Gujarat'], ['9898', 'Gujarat'],
  ['9837', 'UP West/Uttarakhand'], ['9897', 'UP West/Uttarakhand'],
  ['9839', 'UP East'], ['9415', 'UP East'],
  ['9414', 'Rajasthan'], ['9829', 'Rajasthan'],
  ['9425', 'MP/Chhattisgarh'], ['9826', 'MP/Chhattisgarh'],
  ['9431', 'Bihar/Jharkhand'], ['9835', 'Bihar/Jharkhand'],
  ['9846', 'Kerala'], ['9847', 'Kerala'],
  ['9856', 'North East'], ['9862', 'North East'],
  ['9419', 'Jammu & Kashmir'], ['9906', 'Jammu & Kashmir'],
  ['9418', 'Himachal Pradesh'], ['9816', 'Himachal Pradesh'],
  ['9417', 'Punjab'], ['9779', 'Punjab'], ['7527', 'Punjab'],
]

// "+916280195857" → "India — Punjab" | "+14155550123" → "US/Canada" | "12345" → null
export function originOf(number) {
  const raw = String(number || '').trim()
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  if (digits.length < 7) return null

  // Normalize to +CC form: explicit +, or Indian 10-digit local, or 91-prefixed 12-digit
  let e164 = raw.startsWith('+') ? '+' + digits
    : digits.length === 10 && /^[6-9]/.test(digits) ? '+91' + digits
    : digits.length === 12 && digits.startsWith('91') ? '+' + digits
    : '+' + digits

  const country = COUNTRY.find(([p]) => e164.startsWith(p))
  if (!country) return null
  if (country[1] !== 'India') return country[1]

  const local = e164.slice(3)   // 10-digit Indian mobile
  const hit = IN_CIRCLE.find(([p]) => local.startsWith(p))
  return hit ? `India — ${hit[1]}` : 'India'
}
