'use strict';
// Payroll is stored locally. Close at the first app activity on/after the Baghdad boundary.
const firstWorkerCloseMonth = '2026-11';
let workerClosePromise = null;
let lastWorkerAppMonth = payrollBaghdadDay().slice(0,7);
let closedPayoutSaving = false;
function payrollBaghdadDay(now = new Date()){
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Baghdad',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  return ['year','month','day'].map(type=>parts.find(p=>p.type===type).value).join('-');
}
function shiftWorkerMonth(month,delta){
  const [year,m] = month.split('-').map(Number);
  const d=new Date(Date.UTC(year,m-1+delta,1));
  return d.toISOString().slice(0,7);
}
function operationMonth(o){return o.payrollMonth||o.date?.slice(0,7);}
function workerCloseRecord(month){return (db.workerMonthClosures||[]).find(x=>x.month===month);}
function workerMonthLocked(w,month){
  return !!w && ((month>=firstWorkerCloseMonth && month<payrollBaghdadDay().slice(0,7) && !w.delivery) ||
    !!workerCloseRecord(month)?.rows.some(r=>r.worker===w.id));
}
function buildWorkerMonthClosures(data,day){
  const months=data.workerMonthClosures||[], current=day.slice(0,7), additions=[];
  const byMonth = new Map();
  for(const o of data.ops){
    const month=operationMonth(o);
    if(month<firstWorkerCloseMonth||month>=current)continue;
    if(!byMonth.has(month))byMonth.set(month,new Map());
    const map=byMonth.get(month);
    if(!map.has(o.worker))map.set(o.worker,[]);
    map.get(o.worker).push(o);
  }
  for(let month=firstWorkerCloseMonth;month<current;month=shiftWorkerMonth(month,1)){
    if(months.some(c=>c.month===month))continue;
    const rows=[], monthData=byMonth.get(month);
    const workers=data.workers.concat((data.trash||[]).filter(w=>monthData?.has(w.id)||w.endDate));
    for(const w of workers.filter(w=>!w.delivery&&eligibleInMonth(w,month)).sort(compareWorkerDisplay)){
      const {ops,...totals}=calculatePayroll(w,monthData?.get(w.id)||[],month);
      rows.push({worker:w.id,name:w.name,employeeNumber:w.employeeNumber,salary:w.salary,start:w.start||'',endDate:w.endDate||'',totals:{...totals,remaining:Math.round(totals.remaining)}});
    }
    additions.push({month,closedAt:day,dueDate:shiftWorkerMonth(month,1)+'-05',rows});
  }
  return additions.length?{...data,workerMonthClosures:[...months,...additions]}:data;
}
async function synchronizeWorkerMonths(initial=false){
  if(workerClosePromise)return workerClosePromise;
  const now=payrollBaghdadDay(), active=now.slice(0,7);
  const close=buildWorkerMonthClosures(db,now);
  if(close===db&&active===lastWorkerAppMonth)return true;
  // An earlier write owns the current revision; retry on the next focus/tick.
  if(!initial&&document.body.inert)return false;
  workerClosePromise=(async()=>{
    if(close!==db&&!await commitPayrollChange(close))return false;
    const follow=period===lastWorkerAppMonth&&active!==lastWorkerAppMonth;
    lastWorkerAppMonth=active;
    if(follow){
      period=active;
      if(!initial)closeModal();
    }
    if(!initial&&unlocked&&!$('modalroot').firstElementChild)render();
    return true;
  })();
  try{return await workerClosePromise;}finally{workerClosePromise=null;}
}
function workerClosedPayouts(id,month){
  return db.ops.filter(o=>o.worker===id&&o.type==='paid'&&o.payrollMonth===month&&o.workerMonthPayout===true);
}
function frozenWorkerTotals(id,month){
  const row=workerCloseRecord(month)?.rows.find(r=>r.worker===id);
  if(!row)return null;
  const payouts=workerClosedPayouts(id,month);
  const paid=sumWorkerPayouts(payouts,'amount'), withheld=sumWorkerPayouts(payouts,'carriedInstallment');
  return {...row.totals,paid:row.totals.paid+paid,deductions:row.totals.deductions+withheld,
    deduct:row.totals.deduct+withheld,remaining:row.totals.remaining-paid-withheld,
    ops:monthOps(id)};
}
function sumWorkerPayouts(list,key){return list.reduce((t,o)=>t+(Number(o[key])||0),0);}
function workerMonthSelector(){
  const previous=shiftWorkerMonth(payrollBaghdadDay().slice(0,7),-1), close=workerCloseRecord(previous);
  return '<section class="panel"><h2>خلاصة صرف الشهر السابق · العمال</h2>'+
    (close?'<p class="muted">الشهر مقفل بتوقيت بغداد. تسجّل الصرف يدوياً بتاريخ القبض الفعلي؛ موعده المعتاد '+esc(dateDMY(close.dueDate))+'.</p>'+
      '<label for="workerClosedMonth">اختيار شهر مقفل</label><select id="workerClosedMonth" onchange="drawWorkerClosedMonth()">'+
      db.workerMonthClosures.slice().sort((a,b)=>b.month.localeCompare(a.month)).map(c=>'<option value="'+esc(c.month)+'">'+esc(c.month)+'</option>').join('')+
      '</select><div id="workerClosedResults"></div>':
      '<p class="muted">تظهر أول خلاصة بعد نهاية شهر 11/2026. لا يُصرف أي راتب تلقائياً.</p>')+
    '</section>';
}
function workerClosedListHTML(close,forPrint=false){
  const rows=close.rows.map((row,i)=>({i,row,c:frozenWorkerTotals(row.worker,close.month)}));
  const due=rows.reduce((t,x)=>t+Math.max(0,x.row.totals.remaining),0);
  const paid=rows.reduce((t,x)=>t+x.c.paid,0);
  const balance=rows.reduce((t,x)=>t+Math.max(0,x.c.remaining),0);
  return '<p>موعد الصرف المعتاد: '+esc(dateDMY(close.dueDate))+' · لا يتم الدفع تلقائياً.</p>'+
    '<div class="grid">'+card('المتبقي عند إقفال الشهر',due)+card('النقد المصروف للدورة',paid)+card('الباقي للصرف',balance)+'</div>'+
    (rows.length?rows.map(({i,row,c})=>{
      const fresh=workerClosedPayouts(row.worker,close.month);
      return '<div class="item between"><div><strong>'+esc(row.name)+'</strong>'+
        '<div>المصروف '+fmt(c.paid)+' · الباقي '+fmt(Math.max(0,c.remaining))+
        (c.remaining<0?' · زائد عن المستحق '+fmt(-c.remaining):'')+'</div>'+
        workerCloseBreakdown(row,c,forPrint)+fresh.map(o=>'<div class="muted">'+esc(dateDMY(o.date))+' · صُرف '+fmt(o.amount)+
          (o.carriedInstallment?' · استقطاع من المدوّر '+fmt(o.carriedInstallment):'')+'</div>').join('')+
        '</div>'+(!forPrint&&!fresh.length?'<button onclick="openClosedAttendance(\''+esc(close.month)+'\','+i+')">تحديث البصمة / الغياب</button>':'')+
        (!forPrint&&c.remaining>0?'<button class="primary" onclick="openClosedWorkerPayment(\''+esc(close.month)+'\','+i+')">تسجيل صرف</button>':'')+'</div>';
    }).join(''):'<p>ماكو عمال مستحقين في هاي الدورة.</p>')+
    (forPrint?'':'<button onclick="printWorkerClosedMonth()">عرض / طباعة الخلاصة</button>');
}
function workerCloseBreakdown(row,c,forPrint){
  const frozen=row.totals;
  const fields=[
    ['الراتب الشهري الأساسي',row.salary],['الراتب المستحق عن أيام العمل',frozen.earned],
    ['المكافآت',frozen.bonus],['السحوبات / السلف',frozen.advance],['السفريات / الأكل',frozen.safri],
    ['الغياب ('+frozen.absenceDays+' يوم)',frozen.absence],['الخصومات المثبتة عند الإقفال',frozen.deductions],
    ['صافي الراتب عند الإقفال',frozen.earned+frozen.bonus-frozen.advance-frozen.safri-frozen.deduct],
    ['الباقي عند الإقفال',frozen.remaining],['استقطاع من المدوّر بعد الإقفال',c.deductions-frozen.deductions],
    ['المصروف فعلياً',c.paid],['صافي المتبقي للصرف',c.remaining]];
  const table='<table class="statement-table"><tbody>'+fields.map(([label,amount])=>'<tr><th scope="row">'+esc(label)+'</th><td>'+fmt(amount)+'</td></tr>').join('')+'</tbody></table>';
  return forPrint?table:'<details><summary>تفاصيل الراتب</summary>'+table+'</details>';
}
let workerMonthClockStarted=false;
function startWorkerMonthClock(){
  if(workerMonthClockStarted)return;
  workerMonthClockStarted=true;
  const rollover=()=>{if(unlocked&&!document.hidden)void synchronizeWorkerMonths();};
  document.addEventListener('visibilitychange',rollover);
  window.addEventListener('focus',rollover);
  window.addEventListener('pageshow',rollover);
  setInterval(rollover,15000);
}
function drawWorkerClosedMonth(){
  const select=$('workerClosedMonth'), close=workerCloseRecord(select?.value);
  if(close)$('workerClosedResults').innerHTML=workerClosedListHTML(close);
}
function printWorkerClosedMonth(){
  const close=workerCloseRecord($('workerClosedMonth')?.value);
  if(!close)return;
  modal('<div class="between no-print"><button onclick="closeModal()">إغلاق ×</button></div><div class="statement-sheet" id="statementSheet" dir="rtl"><h2>خلاصة صرف رواتب العمال · '+esc(close.month)+'</h2>'+workerClosedListHTML(close,true)+'</div><button onclick="printStatement()">طباعة / حفظ PDF</button>');
}
// Late records belong to their actual work date, never their data-entry date.
function closedAttendanceState(month,index){
  const close=workerCloseRecord(month),row=close?.rows[index];
  if(!row||workerClosedPayouts(row.worker,month).length)return null;
  return {close,row,ops:monthOpsForPeriod(row.worker,month).filter(o=>o.type==='absence')};
}
function openClosedAttendance(month,index,editIndex){
  const state=closedAttendanceState(month,index);
  if(!state)return alert('البصمة مقفلة بعد تسجيل صرف راتب هذا العامل.');
  const {row,ops}=state, edit=ops[editIndex];
  const start=row.start>month+'-01'?row.start:month+'-01';
  const next=shiftWorkerMonth(month,1)+'-01';
  const last=new Date(Date.parse(next+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  const end=row.endDate&&row.endDate<last?row.endDate:last;
  modal('<div class="between"><h2>تحديث البصمة / الغياب · '+esc(row.name)+'</h2><button onclick="closeModal()">إغلاق ×</button></div>'+
    '<p>دورة '+esc(month)+' · اكتب تاريخ الدوام بالشهر السابق، مو تاريخ إدخال البصمة. هذا يصحح الغياب للراتب فقط، ولا يغيّر الشهر الجديد.</p>'+
    ops.map((o,j)=>'<div class="item between"><span>'+esc(dateDMY(o.date))+' · '+Number(o.days)+' يوم · '+fmt(o.amount)+'</span>'+
      '<button onclick="openClosedAttendance(\''+esc(month)+'\','+index+','+j+')">تعديل</button></div>').join('')+
    '<form onsubmit="saveClosedAttendance(event)" data-month="'+esc(month)+'" data-worker-index="'+index+'" data-op-index="'+(edit?editIndex:'')+'">'+
    '<label>تاريخ الغياب الفعلي</label><input type="date" name="workDate" required min="'+esc(start)+'" max="'+esc(end)+'" value="'+esc(edit?.date||end)+'">'+
    '<label>أيام الغياب</label><input type="number" name="days" min="0.5" step="0.5" required value="'+(edit?Number(edit.days):1)+'">'+
    '<label>ملاحظة (اختياري)</label><input name="reason" maxlength="200" value="'+esc(edit?.note||'')+'">'+
    '<p class="muted">الحسم حسب أجر اليوم المثبّت عند الإقفال.</p>'+
    '<button class="primary" type="submit">حفظ وإعادة حساب راتب هذا العامل</button>'+
    (edit?'<button type="button" onclick="removeClosedAttendance(this.form)">إلغاء هذا الغياب</button>':'')+'</form>');
}
let closedAttendanceSaving=false;
function saveClosedAttendance(event){event.preventDefault();return applyClosedAttendance(event.target,false);}
function removeClosedAttendance(form){if(confirm('حذف الغياب وإعادة احتساب راتب هذا العامل؟'))return applyClosedAttendance(form,true);}
async function applyClosedAttendance(form,remove){
  if(closedAttendanceSaving||closedPayoutSaving||!unlocked)return;
  const month=form.dataset.month,index=Number(form.dataset.workerIndex);
  const state=closedAttendanceState(month,index);
  if(!state)return alert('البصمة مقفلة بعد تسجيل الصرف.');
  const {close,row,ops}=state;
  const edit=form.dataset.opIndex===''?null:ops[Number(form.dataset.opIndex)];
  if(remove&&!edit)return;
  const date=form.elements.workDate.value, days=Number(form.elements.days.value);
  const others=ops.filter(o=>o!==edit);
  if(!remove&&(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date.slice(0,7)!==month||
   (row.start&&date<row.start)||(row.endDate&&date>row.endDate)||!Number.isFinite(days)||days<=0||!Number.isInteger(days*2)||
   days+sumWorkerPayouts(others,'days')>row.totals.eligibleDays||others.some(o=>o.date===date)))
    return alert('تأكد من تاريخ الدوام وأيام الغياب. إذا اليوم مسجل، عدّله بدل تكراره.');
  const replacement=remove?null:{...(edit||{id:crypto.randomUUID(),worker:row.worker,type:'absence'}),
    date,days,amount:Number(row.salary||0)/30*days,manual:false,note:form.elements.reason.value.trim(),
    priorMonthAttendanceUpdatedAt:payrollBaghdadDay()};
  const nextOps=edit?db.ops.flatMap(o=>o===edit?(replacement?[replacement]:[]):[o]):[...db.ops,replacement];
  const periodOps=nextOps.filter(o=>o.worker===row.worker&&operationMonth(o)===month&&!o.workerMonthPayout);
  const {ops:_ignored,...totals}=calculatePayroll({salary:row.salary,start:row.start,endDate:row.endDate},periodOps,month);
  const nextRow={...row,totals:{...totals,remaining:Math.round(totals.remaining)}};
  const nextClose={...close,rows:close.rows.map((r,i)=>i===index?nextRow:r)};
  closedAttendanceSaving=true;
  try{
    if(!await commitPayrollChange({...db,ops:nextOps,workerMonthClosures:db.workerMonthClosures.map(c=>c===close?nextClose:c)}))return;
    closeModal();render();
    if($('workerClosedMonth')){$('workerClosedMonth').value=month;drawWorkerClosedMonth();}
  }finally{closedAttendanceSaving=false;}
}
function openClosedWorkerPayment(month,index){
  const close=workerCloseRecord(month),row=close?.rows[index];
  if(!row)return;
  const c=frozenWorkerTotals(row.worker,month);
  if(c.remaining<=0)return alert('هذا الراتب مسدد.');
  const w=db.workers.concat(db.trash||[]).find(w=>w.id===row.worker);
  const possible=availableClosedInstallment(w,row.worker,month);
  const now=payrollBaghdadDay();
  modal('<div class="between"><h2>تسجيل صرف '+esc(row.name)+'</h2><button type="button" onclick="closeModal()">إغلاق ×</button></div>'+
    '<p>راتب '+esc(month)+' · المتبقي '+fmt(c.remaining)+'</p><form onsubmit="saveClosedWorkerPayment(event)" data-month="'+esc(month)+'" data-worker-index="'+index+'">'+
    '<label>تاريخ الصرف الفعلي</label><input type="date" name="paidDate" required min="'+shiftWorkerMonth(month,1)+'-01" max="'+now+'" value="'+now+'">'+
    '<label>المبلغ قبل الاستقطاع (دينار)</label><input type="number" name="gross" required min="1" max="'+c.remaining+'" value="'+c.remaining+'">'+
    (possible>0?'<label><input type="checkbox" name="withhold" style="width:auto"> استقطع من المدوّر · حتى '+fmt(possible)+'</label>':'')+
    '<p class="muted">يسجل البرنامج اللي اندفع فعلياً. ما يحوّل فلوس ولا يغيّر حساب الشهر الجديد.</p><button class="primary" type="submit">تأكيد تسجيل الصرف</button></form>');
}
function availableClosedInstallment(w,id,month){
  const installment=Number(w?.monthlyInstallment)||0, balance=Number(w?.carriedBalance)||0;
  return Math.max(0, Math.floor(Math.min(balance,installment-sumWorkerPayouts(monthOpsForPeriod(id,month),'carriedInstallment'))));
}
function monthOpsForPeriod(id,month){return db.ops.filter(o=>o.worker===id&&operationMonth(o)===month);}
async function saveClosedWorkerPayment(event){
  event.preventDefault();
  if(closedPayoutSaving||closedAttendanceSaving||!unlocked)return;
  const f=event.target,month=f.dataset.month,close=workerCloseRecord(month),row=close?.rows[Number(f.dataset.workerIndex)];
  if(!row)return;
  const gross=Number(f.elements.gross.value),date=f.elements.paidDate.value,now=payrollBaghdadDay();
  const c=frozenWorkerTotals(row.worker,month);
  if(!Number.isSafeInteger(gross)||gross<=0||gross>c.remaining||
     !/^\d{4}-\d{2}-\d{2}$/.test(date)||date<shiftWorkerMonth(month,1)+'-01'||date>now)
    return alert('راجع المبلغ المتبقي وتاريخ الصرف الفعلي.');
  const w=db.workers.concat(db.trash||[]).find(w=>w.id===row.worker);
  const installment=f.elements.withhold?.checked?Math.min(gross,availableClosedInstallment(w,row.worker,month)):0;
  if(f.elements.withhold?.checked&&!installment)return alert('ماكو مبلغ متاح للاستقطاع من المدوّر.');
  const amount=gross-installment;
  if(!confirm('تسجيل صرف '+fmt(amount)+' فعلياً عن راتب '+month+(installment?'، واستقطاع '+fmt(installment)+' من المدوّر':'')+'؟'))return;
  const op={id:crypto.randomUUID(),worker:row.worker,type:'paid',date,amount,note:'صرف عن شهر مقفل '+month,
    payrollMonth:month,workerMonthPayout:true,payrollGroup:'workers',payrollName:row.name,
    ...(installment?{carriedInstallment:installment}:{})};
  const reduce=person=>installment&&person.id===row.worker?{...person,carriedBalance:Number(person.carriedBalance)-installment}:person;
  closedPayoutSaving=true;
  try{
    if(!await commitPayrollChange({...db,workers:db.workers.map(reduce),trash:db.trash.map(reduce),ops:[...db.ops,op]}))return;
    closeModal();
    render();
    if($('workerClosedMonth')){
      $('workerClosedMonth').value=month;drawWorkerClosedMonth();
    }
    alert('تم تسجيل صرف '+fmt(amount)+' عن '+month+'.');
  }finally{closedPayoutSaving=false;}
}
