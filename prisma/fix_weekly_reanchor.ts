// Corrección: re-ancla a la semana real todas las comidas semanales/quincenales ancladas a un día.
// Borra sus PENDING/POSTPONED (que podían haber derivado al futuro) y regenera con la lógica nueva.
import { prisma } from "../lib/db";
import { ensureGenerated } from "../lib/generate";
import { weekdayOfDay, madridDay } from "../lib/madrid";
const D=["dom","lun","mar","mié","jue","vie","sáb"];
const START = process.env.START || madridDay();
async function main(){
  // Ancladas = WEEKLY/BIWEEKLY activas SIN fechas específicas (excluye pulpo, que está en fase escalonada).
  const items = await prisma.item.findMany({ where:{ active:true, category:{in:["WEEKLY","BIWEEKLY"]} } });
  const targets = items.filter(it => !it.specificDates || it.specificDates==="[]" );
  console.log("Re-anclando", targets.length, "comidas. START=",START,`(${D[weekdayOfDay(START)]})`);
  const del = await prisma.doseOccurrence.deleteMany({ where:{ itemId:{in:targets.map(t=>t.id)}, status:{in:["PENDING","POSTPONED"]} } });
  console.log("PENDING/POSTPONED borradas:", del.count);
  await ensureGenerated(prisma, START);
  // Dump de la próxima toma de cada una
  const after = await prisma.item.findMany({ where:{id:{in:targets.map(t=>t.id)}}, include:{occurrences:{where:{status:{in:["PENDING","POSTPONED"]}},orderBy:{dueDate:"asc"},take:1}}, orderBy:[{category:"asc"},{name:"asc"}] });
  for(const it of after){
    const o=it.occurrences[0];
    console.log(`[${it.category}] ${it.name.padEnd(28)} ${it.frequency.padEnd(26)} → ${o?`${o.dueDate}(${D[weekdayOfDay(o.dueDate)]}) pk=${o.periodKey}`:"— SIN PRÓXIMA"}`);
  }
}
main().catch(e=>{console.error(e);process.exit(1);}).finally(()=>process.exit(0));
