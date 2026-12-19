export function buildPatientProfileUpdate(original: Record<string, unknown>, edited: Record<string, unknown>, expectedUpdatedAt: string) {
  if (!expectedUpdatedAt) throw new Error('Reload the patient profile before saving.')
  const changed: Record<string, unknown> = {}
  const clearFields: string[] = []
  for (const [field, value] of Object.entries(edited)) {
    if (value === original[field]) continue
    changed[field] = value
    if (typeof value === 'string' && !value.trim() && original[field]) clearFields.push(field)
  }
  if (clearFields.length && !window.confirm('Clear the following previously saved fields? ' + clearFields.join(', '))) {
    return null
  }
  return { ...changed, expectedUpdatedAt, confirmedClearFields: clearFields }
}

export async function patientSaveError(response: Response): Promise<string> {
  const body = await response.json().catch(() => null)
  const errors = Array.isArray(body?.errors) ? body.errors.map((e: {field: string; message: string}) => `${e.field}: ${e.message}`).join('; ') : ''
  return errors || body?.error || 'Changes were not saved. Review the details and try again.'
}
