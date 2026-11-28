// 把 fixtures 的纸面文件装载为事件。按业务编号去重，可重复执行。
export async function seedFromFixtures(office, signoffs) {
  const existing = new Set(office.auditLog().map(event => event.data.id))
  const results = { inspections: 0, parcelAcceptances: 0, maintenanceAcceptances: 0, skipped: 0 }
  for (const doc of signoffs) {
    if (existing.has(doc.id)) {
      results.skipped += 1
      continue
    }
    if (doc.facility && doc.effective && Array.isArray(doc.uses) && Array.isArray(doc.parcels)) {
      await office.recordInspection(doc)
      results.inspections += 1
    } else if (doc.parcel && doc.acceptOn) {
      await office.acceptParcel(doc)
      results.parcelAcceptances += 1
    } else if (doc.facility && doc.maintenanceHours) {
      await office.acceptMaintenance(doc)
      results.maintenanceAcceptances += 1
    } else {
      throw new Error(`无法识别的种子文件类型：${doc.id}`)
    }
  }
  return results
}
