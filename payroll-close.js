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
  return !!w && month<payrollBaghdadDay().slice(0,7) &&
    (!w.delivery || workerCloseRecord(month)?.rows.some(row=>row.worker===w.id)) &&
    monthOpsForPeriod(w.id,month).some(o=>o.type==='paid');
}
let workerPayrollReturn = null;
let closedWorkerMonthSelection = '';
function openWorkerPayrollMonth(worker,month,fromClosedList=false){
  const record=db.workers.find(w=>w.id===worker);
  if(!record)return;
  workerPayrollReturn={tab,month};
  if(fromClosedList)closedWorkerMonthSelection=month;
  tab=workerTab(record);selected=worker;period=month;render();
}
function returnFromWorkerPayroll(){
  if(workerPayrollReturn){
    ({tab,month:period}=workerPayrollReturn);
    workerPayrollReturn=null;
  }
  selected=null;
  render();
}
function workerMonthTerms(w,month){
  return workerCloseRecord(month)?.rows.find(row=>row.worker===w.id) || w;
}
function refreshUnpaidWorkerTotals(data){
  if(data.ops===db.ops || !data.workerMonthClosures?.length)return data;
  const previous=new Map(db.ops.map(o=>[o.id,o]));
  const next=new Map(data.ops.map(o=>[o.id,o]));
  const changed=new Set([...db.ops.filter(o=>next.get(o.id)!==o),...data.ops.filter(o=>previous.get(o.id)!==o)]
    .filter(o=>o.type!=='paid').map(o=>JSON.stringify([operationMonth(o),o.worker])));
  if(!changed.size)return data;
  return {...data,workerMonthClosures:data.workerMonthClosures.map(close=>({...close,rows:close.rows.map(row=>{
    if(!changed.has(JSON.stringify([close.month,row.worker])) ||
       monthOpsForPeriod(row.worker,close.month).some(o=>o.type==='paid'))return row;
    const records=data.ops.filter(o=>o.worker===row.worker&&operationMonth(o)===close.month&&!o.workerMonthPayout);
    const {ops,...totals}=calculatePayroll(row,records,close.month);
    return {...row,totals:{...totals,remaining:Math.round(totals.remaining)}};
  })}))};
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
  const records=monthOpsForPeriod(id,month);
  if(!records.some(o=>o.type==='paid')){
    const totals=calculatePayroll(row,records,month);
    return salaryRevisedTotals({...totals,remaining:Math.round(totals.remaining)},id,month);
  }
  const payouts=workerClosedPayouts(id,month);
  const paid=sumWorkerPayouts(payouts,'amount'), withheld=sumWorkerPayouts(payouts,'carriedInstallment');
  return salaryRevisedTotals({...row.totals,paid:row.totals.paid+paid,deductions:row.totals.deductions+withheld,
    deduct:row.totals.deduct+withheld,remaining:row.totals.remaining-paid-withheld,
    ops:monthOpsForPeriod(id,month)},id,month);
}
function sumWorkerPayouts(list,key){return list.reduce((t,o)=>t+(Number(o[key])||0),0);}
let closedWorkerQuery='';
function workerMonthSelector(){
  const previous=shiftWorkerMonth(payrollBaghdadDay().slice(0,7),-1), close=workerCloseRecord(previous);
  return '<section class="panel"><h2>خلاصة صرف الشهر السابق · العمال</h2>'+
    (close?'<p class="muted">تگدر تعدّل حساب كل عامل قبل الصرف. موعد الصرف المعتاد '+esc(dateDMY(close.dueDate))+'.</p>'+
      '<label for="workerClosedMonth">اختيار شهر الرواتب</label><select id="workerClosedMonth" onchange="drawWorkerClosedMonth()">'+
      db.workerMonthClosures.slice().sort((a,b)=>b.month.localeCompare(a.month)).map(c=>'<option value="'+esc(c.month)+'">'+esc(c.month)+'</option>').join('')+
      '</select><div class="no-print"><label for="closedWorkerSearch">بحث عن عامل</label><input type="search" id="closedWorkerSearch" placeholder="اكتب اسم العامل أو جزء منه" value="'+esc(closedWorkerQuery)+'" oninput="updateClosedWorkerSearch(this.value)" autocomplete="off"></div><div id="workerClosedResults" aria-live="polite"></div>':
      '<p class="muted">تظهر أول خلاصة بعد نهاية شهر 11/2026. لا يُصرف أي راتب تلقائياً.</p>')+
    '</section>';
}
function workerClosedListHTML(close,forPrint=false){
  const rows=close.rows.map((row,i)=>({i,row,c:frozenWorkerTotals(row.worker,close.month)}));
  const due=rows.reduce((t,{c})=>t+Math.max(0,c.remaining+c.paid),0);
  const paid=rows.reduce((t,x)=>t+x.c.paid,0);
  const balance=rows.reduce((t,x)=>t+Math.max(0,x.c.remaining),0);
  const query=forPrint?'':normalizeWorkerName(closedWorkerQuery);
  const visible=query?rows.filter(({row})=>normalizeWorkerName(row.name).includes(query)):rows;
  return '<p>موعد الصرف المعتاد: '+esc(dateDMY(close.dueDate))+' · لا يتم الدفع تلقائياً.</p>'+
    '<div class="grid">'+card('صافي المستحق بعد الغياب والاستقطاعات',due)+card('المدفوع فعلياً',paid)+card('المبلغ الجاهز للصرف',balance)+'</div>'+
    (visible.length?visible.map(({i,row,c})=>{
      const fresh=workerClosedPayouts(row.worker,close.month);
      return '<div class="item between"><div><strong>'+esc(row.name)+'</strong>'+
        '<div>حسم الغياب '+fmt(c.absence)+' · الجاهز للصرف '+fmt(Math.max(0,c.remaining))+' · المدفوع فعلياً '+fmt(c.paid)+
        (c.remaining<0?' · زائد عن المستحق '+fmt(-c.remaining):'')+'</div>'+
        payrollDeficitBadge(c)+workerCloseBreakdown(row,c,forPrint)+fresh.map(o=>'<div class="muted">'+esc(dateDMY(o.date))+' · صُرف '+fmt(o.amount)+
          (o.carriedInstallment?' · استقطاع من المدوّر '+fmt(o.carriedInstallment):'')+'</div>').join('')+
        '</div>'+(!forPrint?monthOpsForPeriod(row.worker,close.month).filter(isArchivedWorkerPayout).map(o=>'<button'+paidSlipAttr(o.id)+'>كشف الصرف · '+esc(dateDMY(o.date))+'</button>').join(''):'')+(!forPrint&&!c.ops.some(o=>o.type==='paid')?'<button onclick="openClosedAttendance(\''+esc(close.month)+'\','+i+')">تحديث البصمة / الغياب</button>':'')+
        (!forPrint&&db.workers.some(w=>w.id===row.worker)?'<button data-worker="'+esc(row.worker)+'" data-month="'+esc(close.month)+'" onclick="openWorkerPayrollMonth(this.dataset.worker,this.dataset.month,true)">فتح الحساب</button>':'')+
        (!forPrint?payrollDeficitButton(row.worker,close.month,c):'')+(!forPrint&&c.remaining>0?'<button class="primary" onclick="openClosedWorkerPayment(\''+esc(close.month)+'\','+i+')">تسجيل صرف</button>':'')+'</div>';
    }).join(''):query?'<p>ماكو عامل يطابق البحث بهالشهر.</p>':'<p>ماكو عمال مستحقين في هاي الدورة.</p>')+
    (forPrint?'':'<button onclick="printWorkerClosedMonth()">عرض / طباعة الخلاصة</button>');
}
function workerCloseBreakdown(row,c,forPrint){
  const frozen=c.ops.some(o=>o.type==='paid')?row.totals:c;
  const fields=[
    ['الراتب الشهري الأساسي',row.salary],['الراتب المستحق عن أيام العمل',frozen.earned],
    ['المكافآت',frozen.bonus],['السحوبات / السلف',frozen.advance],['السفريات / الأكل',frozen.safri],
    ['الغياب ('+frozen.absenceDays+' يوم)',frozen.absence],['الخصومات',frozen.deductions],
    ['صافي الراتب',frozen.earned+frozen.bonus-frozen.advance-frozen.safri-frozen.deduct],
    ['الباقي قبل صرف الدورة',frozen.remaining],['استقطاع من المدوّر عند الصرف',c.deductions-frozen.deductions],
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
function updateClosedWorkerSearch(value){closedWorkerQuery=value;drawWorkerClosedMonth();}
function drawWorkerClosedMonth(){
  const select=$('workerClosedMonth'), close=workerCloseRecord(select?.value);
  if(close){
    closedWorkerMonthSelection=close.month;
    $('workerClosedResults').innerHTML=workerClosedListHTML(close);
  }
}
function printWorkerClosedMonth(){
  const close=workerCloseRecord($('workerClosedMonth')?.value);
  if(!close)return;
  modal('<div class="between no-print"><button onclick="closeModal()">إغلاق ×</button></div><div class="statement-sheet" id="statementSheet" dir="rtl"><h2>خلاصة صرف رواتب العمال · '+esc(close.month)+'</h2>'+workerClosedListHTML(close,true)+'</div><button onclick="printStatement()">طباعة / حفظ PDF</button>');
}
// Late records belong to their actual work date, never their data-entry date.
function closedAttendanceState(month,index){
  const close=workerCloseRecord(month),row=close?.rows[index];
  if(!row||monthOpsForPeriod(row.worker,month).some(o=>o.type==='paid'))return null;
  return {close,row,ops:monthOpsForPeriod(row.worker,month).filter(o=>o.type==='absence')};
}
function openClosedAttendance(month,index,editIndex){
  const state=closedAttendanceState(month,index);
  if(!state)return alert('البصمة مقفلة بعد تسجيل صرف راتب هذا العامل.');
  const {row,ops}=state, edit=ops[editIndex];
  const totals=frozenWorkerTotals(row.worker,month);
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
    '<p>حسم الغياب المسجّل: '+fmt(totals.absence)+' · المبلغ الجاهز للصرف: '+fmt(Math.max(0,totals.remaining))+'</p>'+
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
    date,payrollMonth:month,days,amount:Number(row.salary||0)/30*days,manual:false,note:form.elements.reason.value.trim(),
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
  if(salaryRevisions(row.worker,month).length)return openSalaryDifferencePayment(row.worker,month);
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
  if(closedPayoutSaving||closedAttendanceSaving||!unlocked||document.body.inert)return;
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
  const op={id:crypto.randomUUID(),worker:row.worker,type:'paid',date,amount,note:'صرف راتب شهر '+month,
    payrollMonth:month,workerMonthPayout:true,payrollGroup:'workers',payrollName:row.name,
    ...(installment?{carriedInstallment:installment}:{})};
  const {ops:records,...totals}=c;
  const payoutRow=records.some(o=>o.type==='paid')?row:{...row,totals};
  const workerMonthClosures=db.workerMonthClosures.map(entry=>entry===close
    ? {...close,rows:close.rows.map(r=>r===row?payoutRow:r)}
    : entry);
  op.paidStatementV1=closedPaidSlipStatement(payoutRow,op);
  const reduce=person=>installment&&person.id===row.worker?{...person,carriedBalance:Number(person.carriedBalance)-installment}:person;
  closedPayoutSaving=true;
  try{
    if(!await commitPayrollChange({...db,workerMonthClosures,workers:db.workers.map(reduce),trash:db.trash.map(reduce),ops:[...db.ops,op]}))return;
    closeModal();
    render();
    if($('workerClosedMonth')){
      $('workerClosedMonth').value=month;drawWorkerClosedMonth();
    }
    openWorkerPaidSlip(op.id);
  }finally{closedPayoutSaving=false;}
}

// Paid slips keep the amounts and dates of the actual payout separate from report amendments.
const paidSlipFields=[['earned','الراتب المستحق'],['bonus','المكافآت'],['advance','السلف'],['safri','السفريات'],['absence','حسم الغياب'],['deductions','الخصومات والاستقطاعات'],['paid','المصروف في الدورة'],['remaining','باقي الدورة وقت الصرف']];
const paidSlipAmendmentTypes={bonus:'مكافأة',advance:'سلفة مسجّلة بالكشف',safri:'سفري',absence:'حسم غياب',deduct:'خصم',other:'تسوية تفاصيل أخرى',note:'ملاحظة فقط'};
let paidSlipSaving=false, paidSlipMonth='';
function paidSlipOperations(ops){
 return ops.map(({id,type,date,amount,days,meal,carriedInstallment})=>({id,type,date,amount,days,meal,carriedInstallment}));
}
function paidSlipTotals(c){
 return Object.fromEntries(paidSlipFields.map(([key])=>[key,Number(c[key])||0]));
}
function workerPaidSlipStatement(w,op,c,ops){
 return {month:operationMonth(op),name:String(w.name||op.payrollName||''),salary:Number(w.salary)||0,
  date:op.date,amount:Number(op.amount)||0,installment:Number(op.carriedInstallment)||0,totals:paidSlipTotals(c),
  absenceDays:Number(c.absenceDays)||0,ops:paidSlipOperations(ops)};
}
function closedPaidSlipStatement(row,op){
 const records=monthOpsForPeriod(row.worker,operationMonth(op));
 const prior=workerClosedPayouts(row.worker,operationMonth(op));
 const paid=sumWorkerPayouts(prior,'amount')+Number(op.amount||0);
 const withheld=sumWorkerPayouts(prior,'carriedInstallment')+Number(op.carriedInstallment||0);
 const t=row.totals;
 return workerPaidSlipStatement(row,op,salaryRevisedTotals({...t,paid:t.paid+paid,deductions:t.deductions+withheld,
  remaining:t.remaining-paid-withheld},row.worker,operationMonth(op)),[...records,op]);
}
function isArchivedWorkerPayout(op){
 if(!op||op.type!=='paid')return false;
 if(op.paidStatementV1||op.workerMonthPayout||op.payrollGroup==='workers')return true;
 if(op.payrollGroup==='delivery'||op.deliverySettlement)return false;
 const w=db.workers.concat(db.trash||[]).find(w=>w.id===op.worker);
 return !!w&&!w.delivery||!!workerCloseRecord(operationMonth(op))?.rows.some(r=>r.worker===op.worker);
}
function paidSlipData(op){
 if(op.paidStatementV1)return {...op.paidStatementV1,legacy:!!op.paidStatementV1.legacy};
 const month=operationMonth(op),row=workerCloseRecord(month)?.rows.find(r=>r.worker===op.worker);
 const worker=db.workers.concat(db.trash||[]).find(w=>w.id===op.worker);
 const records=db.ops.slice(0,db.ops.indexOf(op)+1).filter(o=>o.worker===op.worker&&operationMonth(o)===month);
 const base={month,name:op.payrollName||row?.name||worker?.name||'عامل',date:op.date,amount:Number(op.amount)||0,
  installment:Number(op.carriedInstallment)||0,legacy:true,ops:paidSlipOperations(records)};
 if(!op.workerMonthPayout||!row)return base;
 const paid=sumWorkerPayouts(records.filter(o=>o.workerMonthPayout&&o.type==='paid'),'amount');
 const withheld=sumWorkerPayouts(records.filter(o=>o.workerMonthPayout&&o.type==='paid'),'carriedInstallment');
 const t=row.totals;
 return {...base,salary:row.salary,absenceDays:t.absenceDays,
  totals:paidSlipTotals({...t,paid:t.paid+paid,deductions:t.deductions+withheld,remaining:t.remaining-paid-withheld})};
}
function paidSlipAttr(id){
 return ' data-paid-slip="'+esc(id)+'" onclick="openWorkerPaidSlip(this.dataset.paidSlip)"';
}
function workerPaidSlipLinksForWorker(worker,month){
 const payouts=monthOpsForPeriod(worker,month).filter(isArchivedWorkerPayout).slice().reverse();
 return payouts.length?'<details><summary>كشوف الصرف المحفوظة لهذا الشهر</summary>'+
  payouts.map(o=>'<button'+paidSlipAttr(o.id)+'>كشف صرف '+esc(dateDMY(o.date))+' · '+fmt(o.amount)+'</button>').join('')+'</details>':'';
}
function workerPaidSlipsPanel(){
 const payouts=db.ops.filter(isArchivedWorkerPayout);
 const months=[...new Set(payouts.map(operationMonth))].filter(m=>/^\d{4}-\d{2}$/.test(m)).sort().reverse();
 if(!months.includes(paidSlipMonth))paidSlipMonth=months[0]||'';
 return '<section class="panel"><h2>كشوف الرواتب المصروفة · العمال</h2>'+
  (months.length?'<label for="paidSlipMonth">شهر استحقاق الراتب</label><select id="paidSlipMonth" onchange="paidSlipMonth=this.value;drawWorkerPaidSlips()">'+
   months.map(m=>'<option value="'+esc(m)+'" '+(m===paidSlipMonth?'selected':'')+'>'+esc(m.slice(5)+'/'+m.slice(0,4))+'</option>').join('')+
   '</select><div id="paidSlipResults"></div>':'<p class="muted">تظهر هنا كشوف العمال بعد تسجيل الصرف.</p>')+'</section>';
}
function drawWorkerPaidSlips(){
 const view=$('paidSlipResults');if(!view)return;
 view.innerHTML=db.ops.filter(o=>isArchivedWorkerPayout(o)&&operationMonth(o)===paidSlipMonth).slice().reverse().map(o=>{
  const p=paidSlipData(o);
  return '<div class="item between"><div><strong>'+esc(p.name)+'</strong><div class="muted">'+esc(dateDMY(o.date))+' · '+fmt(o.amount)+'</div></div><button'+paidSlipAttr(o.id)+'>فتح الكشف</button></div>';
 }).join('');
}
function paidSlipEntryText(o){
 const days=o.type==='absence'&&o.days?' ('+o.days+' يوم)':'';
 return [dateDMY(o.date),(names[o.type]||'حركة')+days,o.meal,fmt(o.amount),o.carriedInstallment?'استقطاع من المدوّر '+fmt(o.carriedInstallment):''].filter(Boolean).join(' · ');
}
function paidSlipAmendments(o){
 return Array.isArray(o.paidStatementCorrectionsV1)?o.paidStatementCorrectionsV1:[];
}
function paidSlipParts(o){
 const p=paidSlipData(o), amendments=paidSlipAmendments(o);
 const delta=amendments.reduce((sum,a)=>sum+a.delta,0);
 const head=['كشف راتب مصروف · '+p.name,'شهر الراتب: '+p.month,'تاريخ الصرف المسجّل: '+dateDMY(o.date),
  'المبلغ المصروف فعلياً: '+fmt(o.amount),...(o.carriedInstallment?['الاستقطاع المسجّل من المدوّر: '+fmt(o.carriedInstallment)]:[])];
 const note=p.legacy?'هذا كشف من السجل المتوفر؛ التفاصيل اللي ما كانت محفوظة ما نكدر نرجعها.':
  (p.date!==o.date||p.amount!==o.amount?'تم تغيير بيانات الصرف بسجل العمليات بعد حفظ النسخة. الأصل: '+dateDMY(p.date)+' · '+fmt(p.amount):'التفاصيل الأصلية محفوظة مثل ما كانت وقت الصرف.');
 const fields=p.totals?[['الراتب الشهري الأساسي',p.salary],...paidSlipFields.map(([key,label])=>[key==='absence'?label+' ('+p.absenceDays+' يوم)':label,p.totals[key]])]:[];
 const differences=amendments.length?['أثر تصحيحات الكشف: '+paidSlipSigned(delta),
  ...(p.totals?[paidSlipDifference(Math.round(p.totals.remaining)+delta)+(p.legacy?' حسب البيانات المتوفرة':'')]:[]),
  'هذا الفرق للمراجعة فقط. ما يضيف صرف أو مصروف جديد.']:[];
 return {head,note,fields,operations:p.ops.map(paidSlipEntryText),amendments,differences};
}
function paidSlipSigned(n){return n===0?fmt(0):(n<0?'−':'+')+fmt(Math.abs(n));}
function paidSlipDifference(n){
 return n===0?'فرق الكشف بعد التصحيح: '+fmt(0):n>0?'فرق لصالح العامل حسب الكشف: '+fmt(n):'صرف زائد حسب الكشف: '+fmt(-n);
}
function openWorkerPaidSlip(id,showCorrected=true){
 if(!unlocked)return;
 const o=db.ops.find(o=>o.id===id&&isArchivedWorkerPayout(o));if(!o)return;
 const p=paidSlipParts(o);
 const fields=p.fields.length?'<table class="statement-table"><tbody>'+p.fields.map(([label,amount])=>'<tr><th scope="row">'+esc(label)+'</th><td>'+fmt(amount)+'</td></tr>').join('')+'</tbody></table>':'';
 const original='<h3>الحركات المسجّلة</h3>'+ (p.operations.length?'<ul>'+p.operations.map(s=>'<li>'+esc(s)+'</li>').join('')+'</ul>':'<p>لا توجد تفاصيل أخرى في السجل.</p>');
 const corrected=showCorrected&&p.amendments.length?'<h3>التصحيحات</h3><ul>'+p.amendments.map(a=>
  '<li>'+esc(dateDMY(a.date)+' · '+paidSlipAmendmentTypes[a.type]+' · '+paidSlipSigned(a.delta)+' · '+a.reason)+'</li>').join('')+
  '</ul>'+p.differences.map(s=>'<p>'+esc(s)+'</p>').join(''):'';
 modal('<div class="between no-print"><h2>الراتب المصروف</h2><button onclick="closeModal()">إغلاق ×</button></div>'+
 '<div class="statement-sheet" id="statementSheet" dir="rtl"><div class="statement-head"><h2>'+esc(p.head[0])+'</h2>'+
 p.head.slice(1).map(t=>'<p>'+esc(t)+'</p>').join('')+'</div><p class="muted">'+esc(p.note)+'</p>'+fields+original+corrected+'</div>'+
 '<div class="actions no-print"><button onclick="printStatement()">طباعة / حفظ PDF</button>'+
 '<button data-paid-slip="'+esc(id)+'" onclick="shareWorkerPaidSlip(this.dataset.paidSlip)">مشاركة الكشف</button>'+
 salaryRevisionLinks(o.worker,operationMonth(o))+
 '<button data-paid-slip="'+esc(id)+'" onclick="openWorkerPaidSlipCorrection(this.dataset.paidSlip)">إضافة ملاحظة على الكشف الأصلي</button>'+
 (o.amount>0?'<button class="primary" data-paid-slip="'+esc(id)+'" onclick="transferWorkerPaidExpense(this.dataset.paidSlip)">ترحيل هذا الصرف إلى المصروفات</button>':'')+
 '<button data-paid-slip="'+esc(id)+'" onclick="showWorkerPaidExpenseSummary(this.dataset.paidSlip)">ملخّص مصروفات يوم الصرف</button>'+
 (p.amendments.length?'<button data-paid-slip="'+esc(id)+'" onclick="openWorkerPaidSlip(this.dataset.paidSlip,'+(!showCorrected)+')">'+(showCorrected?'عرض الأصل':'عرض التصحيحات')+'</button>':'')+'</div>');
 $('statementSheet').dataset.corrected=String(showCorrected);
}
function openWorkerPaidSlipCorrection(id){
 if(!unlocked||!db.ops.some(o=>o.id===id&&isArchivedWorkerPayout(o)))return;
 modal('<div class="between"><h2>تصحيح تفاصيل الكشف</h2><button data-paid-slip="'+esc(id)+'" onclick="openWorkerPaidSlip(this.dataset.paidSlip,true)">رجوع</button></div>'+
 '<p>يبقى الكشف الأصلي محفوظ. هذا التصحيح ما يغيّر مبلغ الصرف الفعلي، ولا يسجّل حركة مالية.</p>'+
 '<form data-paid-slip="'+esc(id)+'" onsubmit="saveWorkerPaidSlipCorrection(event)">'+
 '<label>نوع التصحيح<select name="type" required onchange="this.form.elements.delta.disabled=this.value===\'note\';if(this.value===\'note\')this.form.elements.delta.value=0"><option value="">اختر النوع</option>'+
 Object.entries(paidSlipAmendmentTypes).map(([key,label])=>'<option value="'+key+'">'+esc(label)+'</option>').join('')+'</select></label>'+
 '<label>أثر التصحيح بالدينار على مستحق العامل<input name="delta" type="number" min="-999999999999" max="999999999999" step="1" required value="0"></label>'+
 '<p class="muted">إذا مستحق العامل يزيد اكتب موجب، وإذا ينقص (مثل خصم منسي) اكتب سالب. للملاحظة فقط خلي صفر.</p>'+
 '<label>التفاصيل وسبب التصحيح<textarea name="reason" required maxlength="300"></textarea></label>'+
 '<button class="primary" type="submit">حفظ التصحيح</button></form>');
}
async function saveWorkerPaidSlipCorrection(event){
 event.preventDefault();if(!unlocked||paidSlipSaving||closedPayoutSaving||closedAttendanceSaving||document.body.inert)return;
 const f=event.target,o=db.ops.find(o=>o.id===f.dataset.paidSlip&&isArchivedWorkerPayout(o));
 if(!o)return alert('كشف الصرف غير موجود.');
 const type=f.elements.type.value,delta=type==='note'?0:Number(f.elements.delta.value),reason=f.elements.reason.value.trim();
 if(!Object.hasOwn(paidSlipAmendmentTypes,type)||!Number.isSafeInteger(delta)||Math.abs(delta)>999999999999||!reason||reason.length>300)
  return alert('اختر نوع التصحيح واكتب السبب والمبلغ الصحيح.');
 if(!confirm('حفظ التصحيح؟ يبقى المبلغ المصروف وتاريخه مثل ما تسجّلن.'))return;
 const correction={id:crypto.randomUUID(),date:payrollBaghdadDay(),at:new Date().toISOString(),type,delta,reason};
 paidSlipSaving=true;
 try{
  const ops=db.ops.map(entry=>entry===o?{...entry,paidStatementV1:entry.paidStatementV1||paidSlipData(o),paidStatementCorrectionsV1:[...paidSlipAmendments(o),correction]}:entry);
  if(await commitPayrollChange({...db,ops}))openWorkerPaidSlip(o.id,true);
 }finally{paidSlipSaving=false;}
}
function showWorkerPaidExpenseSummary(id){
 const o=db.ops.find(o=>o.id===id&&isArchivedWorkerPayout(o));
 if(unlocked&&o)showPaidExpenseConfirmation(o);
}
async function shareWorkerPaidSlip(id){
 if(!unlocked)return;
 const o=db.ops.find(o=>o.id===id&&isArchivedWorkerPayout(o));if(!o)return;
 const p=paidSlipParts(o),corrected=$('statementSheet')?.dataset.corrected==='true';
 const text=[...p.head,p.note,...p.fields.map(([label,amount])=>label+': '+fmt(amount)),...p.operations,
  ...(corrected?[...p.amendments.map(a=>[dateDMY(a.date),paidSlipAmendmentTypes[a.type],paidSlipSigned(a.delta),a.reason].join(' · ')),...p.differences]:[])].join('\n');
 if(navigator.share){try{await navigator.share({title:'كشف راتب مصروف',text});return;}catch(e){if(e.name==='AbortError')return;}}
 try{await navigator.clipboard.writeText(text);alert('تم نسخ الكشف للمشاركة.');}catch{alert('استخدم طباعة / حفظ PDF لمشاركة الكشف.');}
}

// Financial corrections are scoped to one worker and one earning month. Actual payments are separate.
const salaryRevisionFields=[['earned','الراتب المستحق'],['bonus','المكافآت'],['advance','السلف'],['safri','السفري'],['absence','حسم الغياب'],['deductions','الخصومات (بدون قسط المدوّر)']];
let salaryRevisionSaving=false;
const salaryRevisions=(worker,month)=>(db.workerSalaryRevisionsV1||[]).filter(r=>r.worker===worker&&r.month===month);
function salaryRevisedTotals(t,worker,month){
 const revisions=salaryRevisions(worker,month);
 const transferred=payrollDeficitForMonth(worker,month);
 if(!revisions.length&&!transferred)return t;
 const next={...t};
 for(const r of revisions)for(const [key] of salaryRevisionFields)next[key]+=r.after[key]-r.before[key];
 next.deduct=next.deductions+next.absence+(Number(t.deliveryFee)||0);
 const raw=revisions.length?next.earned+next.bonus-next.advance-next.safri-next.deduct-next.paid:t.remaining;
 next.remaining=Math.round(raw+transferred);
 next.carriedDeficit=transferred;
 return next;
}
function salaryRevisionContext(worker,month){
 if(!unlocked||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month>payrollBaghdadDay().slice(0,7))return null;
 const w=db.workers.concat(db.trash||[]).find(w=>w.id===worker);
 const row=workerCloseRecord(month)?.rows.find(r=>r.worker===worker);
 if((!w&&!row)||(w?.delivery&&!row)||(!row&&workerMonthLocked(w,month)))return null;
 const ops=monthOpsForPeriod(worker,month);
 const c=row?frozenWorkerTotals(worker,month):salaryRevisedTotals(calculatePayroll(w,ops,month),worker,month);
 const payments=ops.filter(o=>o.type==='paid');
 const withheld=sumWorkerPayouts(payments,'carriedInstallment');
 const before=Object.fromEntries(salaryRevisionFields.map(([key])=>[key,Math.round(c[key]-(key==='deductions'?withheld:0))]));
 const revisions=salaryRevisions(worker,month);
 const stamp=[...Object.values(before),c.paid,withheld,revisions.length,c.carriedDeficit||0].join(':');
 return {worker,month,w,row,c,before,withheld,revisions,stamp};
}
function salaryRevisionDataAttr(worker,month){
 return ' data-salary-worker="'+esc(worker)+'" data-salary-month="'+esc(month)+'"';
}
function salaryRevisionLinks(worker,month){
 const attrs=salaryRevisionDataAttr(worker,month);
 return '<button class="primary"'+attrs+' onclick="openSalaryRevision(this.dataset.salaryWorker,this.dataset.salaryMonth)">تعديل بنود الراتب</button>'+
  (salaryRevisions(worker,month).length?'<button'+attrs+' onclick="openSalaryRevisionSummary(this.dataset.salaryWorker,this.dataset.salaryMonth)">فتح الكشف المصحّح</button>':'');
}
function salaryRevisionBalance(fields,paid,withheld){
 return fields.earned+fields.bonus-fields.advance-fields.safri-fields.absence-fields.deductions-paid-withheld;
}
function salaryRevisionCaption(n){
 return n>0?'الباقي للصرف: '+fmt(n):n<0?'مصروف زائد: '+fmt(-n)+' (ما ينخصم تلقائياً)':'ماكو فرق للصرف';
}
function readSalaryRevisionFields(form){
 const vals={};
 for(const [key] of salaryRevisionFields){
  const raw=form.elements[key].value,v=Number(raw);
  if(!raw||!Number.isSafeInteger(v)||v<0||v>999999999999)return null;
  vals[key]=v;
 }
 return vals;
}
function redrawSalaryRevision(form){
 const fields=readSalaryRevisionFields(form),s=salaryRevisionContext(form.dataset.salaryWorker,form.dataset.salaryMonth);
 const target=form.querySelector('[data-revision-balance]');
 if(target)target.textContent=s&&fields?salaryRevisionCaption(salaryRevisionBalance(fields,s.c.paid,s.withheld)+(s.c.carriedDeficit||0)):'أكمل مبالغ الكشف.';
}
function openSalaryRevision(worker,month){
 const s=salaryRevisionContext(worker,month);
 if(!s)return alert('ماكو بيانات كافية لتعديل هذا الراتب بأمان. راجع كشف الصرف القديم أولاً.');
 const data=salaryRevisionDataAttr(worker,month);
 modal('<div class="between"><h2>تعديل الراتب من الكشف · '+esc(s.row?.name||s.w?.name)+'</h2><button onclick="closeModal()">إغلاق ×</button></div>'+
 '<p>شهر الراتب: '+esc(month)+' · المصروف المسجّل '+fmt(s.c.paid)+' · استقطاع المدوّر المسجّل '+fmt(s.withheld)+'</p>'+
 (!s.row&&month<payrollBaghdadDay().slice(0,7)?'<p class="muted">الدورة قديمة. راجع المستحق مع كشفك الأصلي قبل اعتماد الأرقام.</p>':'')+
 '<form'+data+' data-revision-stamp="'+s.stamp+'" oninput="redrawSalaryRevision(this)" onsubmit="saveSalaryRevision(event)"><div class="grid">'+
 salaryRevisionFields.map(([key,label])=>'<label>'+esc(label)+'<input type="number" name="'+key+'" min="0" max="999999999999" step="1" required value="'+s.before[key]+'"></label>').join('')+
 '</div><p data-revision-balance aria-live="polite">'+esc(salaryRevisionCaption(salaryRevisionBalance(s.before,s.c.paid,s.withheld)+(s.c.carriedDeficit||0)))+'</p>'+
 '<label>سبب تعديل الراتب<textarea name="reason" maxlength="300" required></textarea></label>'+
 '<p class="muted">التعديل يحدّث مستحق هالشهر. مبلغ الصرف المسجّل ما يتغيّر. يبقى سجل الحركات الأصلية محفوظ. سجّل الفرق بعد ما تدفعه فعلياً.</p>'+
 '<button class="primary" type="submit">اعتماد الراتب المصحّح</button></form>');
}
async function saveSalaryRevision(event){
 event.preventDefault();if(salaryRevisionSaving||!unlocked||document.body.inert)return;
 const f=event.target,s=salaryRevisionContext(f.dataset.salaryWorker,f.dataset.salaryMonth),after=readSalaryRevisionFields(f);
 const reason=f.elements.reason.value.trim();
 if(!s||f.dataset.revisionStamp!==s.stamp||!after||!reason||reason.length>300)return alert('راجع القيم وسبب التعديل.');
 if(salaryRevisionFields.every(([key])=>after[key]===s.before[key]))return alert('ماكو تغيير بالمبالغ.');
 const result=salaryRevisionBalance(after,s.c.paid,s.withheld)+(s.c.carriedDeficit||0);
 if(after.earned+after.bonus>999999999999||Math.abs(result)>999999999999)return alert('راجع إجمالي الراتب.');
 if(!confirm('اعتماد الراتب المصحّح لدورة '+s.month+'؟ '+salaryRevisionCaption(result)+'\nلا ينشئ هذا الزر أي صرف.'))return;
 const revision={id:crypto.randomUUID(),worker:s.worker,month:s.month,date:payrollBaghdadDay(),at:new Date().toISOString(),before:s.before,after,reason};
 salaryRevisionSaving=true;
 try{
  if(await commitPayrollChange({...db,workerSalaryRevisionsV1:[...(db.workerSalaryRevisionsV1||[]),revision]})){
   render();openSalaryRevisionSummary(s.worker,s.month);
  }
 }finally{salaryRevisionSaving=false;}
}
function openSalaryRevisionSummary(worker,month){
 const s=salaryRevisionContext(worker,month);
 if(!s)return alert('ماكو بيانات كافية لهذا الشهر. تفاصيل كشف الصرف الأصلي تبقى متاحة.');
 const name=s.row?.name||s.w?.name,data=salaryRevisionDataAttr(worker,month);
 const deadline=s.c.remaining, last=s.revisions.at(-1);
 const history=s.revisions.map(r=>'<li>'+esc(dateDMY(r.date)+' · '+r.reason)+'<ul>'+
   salaryRevisionFields.filter(([key])=>r.before[key]!==r.after[key]).map(([key,label])=>'<li>'+esc(label+' '+fmt(r.before[key])+' ← '+fmt(r.after[key]))+'</li>').join('')+'</ul></li>').join('');
 modal('<div class="between no-print"><h2>كشف الراتب المعتمد</h2><button onclick="closeModal()">إغلاق ×</button></div>'+
  '<div id="statementSheet" class="statement-sheet" dir="rtl"><h2>'+esc(name)+'</h2><p>شهر الراتب: '+esc(month)+'</p>'+
  '<table class="statement-table"><tbody>'+salaryRevisionFields.map(([key,label])=>'<tr><th scope="row">'+esc(label)+'</th><td>'+fmt(s.before[key])+'</td></tr>').join('')+'</tbody></table>'+
  '<p>صافي الراتب المصحّح: '+fmt(salaryRevisionBalance(s.before,0,0))+' · الاستقطاع المسجّل من المدوّر: '+fmt(s.withheld)+'</p>'+
  (last?'<p>الصافي قبل آخر تعديل: '+fmt(salaryRevisionBalance(last.before,0,0))+' · فرق آخر تعديل: '+paidSlipSigned(salaryRevisionBalance(last.after,0,0)-salaryRevisionBalance(last.before,0,0))+'</p>':'')+
  '<p>المصروف فعلياً: '+fmt(s.c.paid)+'</p><p>'+esc(salaryRevisionCaption(deadline))+'</p>'+payrollDeficitBadge(s.c)+
  '<h3>حركات الصرف</h3><ul>'+monthOpsForPeriod(worker,month).filter(o=>o.type==='paid').map(o=>'<li>'+esc(paidSlipEntryText(o))+'</li>').join('')+'</ul>'+
 '<h3>الحركات الأصلية من السجل</h3><ul>'+monthOpsForPeriod(worker,month).filter(o=>o.type!=='paid').map(o=>'<li>'+esc(paidSlipEntryText(o))+'</li>').join('')+'</ul></div>'+
  '<div class="actions"><button'+data+' onclick="openSalaryRevision(this.dataset.salaryWorker,this.dataset.salaryMonth)">تعديل الراتب</button>'+
  payrollDeficitButton(worker,month,s.c)+(deadline>0?'<button class="primary"'+data+' onclick="openSalaryDifferencePayment(this.dataset.salaryWorker,this.dataset.salaryMonth)">تسجيل صرف المتبقي</button>':'')+
  '<button onclick="printStatement()">طباعة / حفظ PDF</button><button onclick="shareRevisedWorkerSalary()">مشاركة الكشف</button></div>'+
  (history?'<details><summary>سجل تعديلات الراتب</summary><ol>'+history+'</ol></details>':''));
}
async function shareRevisedWorkerSalary(){
 const node=$('statementSheet');if(!unlocked||!node)return;
 const text=node.innerText;
 if(navigator.share){try{await navigator.share({title:'كشف الراتب المعتمد',text});return;}catch(e){if(e.name==='AbortError')return;}}
 try{await navigator.clipboard.writeText(text);alert('تم نسخ الكشف للمشاركة.');}catch{alert('استخدم طباعة / حفظ PDF لمشاركة الكشف.');}
}
function openSalaryDifferencePayment(worker,month){
 const s=salaryRevisionContext(worker,month);
 if(!s||!s.revisions.length||s.c.remaining<=0)return alert('ماكو مبلغ باقي للصرف.');
 modal('<div class="between"><h2>صرف المتبقي لهذا الراتب</h2><button'+salaryRevisionDataAttr(worker,month)+' onclick="openSalaryRevisionSummary(this.dataset.salaryWorker,this.dataset.salaryMonth)">رجوع للكشف</button></div>'+
 '<p>شهر الراتب: '+esc(month)+' · الباقي الآن '+fmt(s.c.remaining)+'</p>'+
 '<form'+salaryRevisionDataAttr(worker,month)+' onsubmit="saveSalaryDifferencePayment(event)">'+
 '<label>التاريخ الفعلي للصرف<input name="date" type="date" required min="'+esc(month)+'-01" max="'+payrollBaghdadDay()+'" value="'+payrollBaghdadDay()+'"></label>'+
 '<label>مبلغ الفرق اللي دفعته فعلياً<input name="gross" type="number" required min="1" max="'+Math.floor(s.c.remaining)+'" value="'+Math.floor(s.c.remaining)+'"></label>'+
 '<p class="muted">هذا الزر يسجّل المبلغ فقط، ما يحوّل فلوس. اضغط تأكيد بعد ما تدفع.</p><button class="primary">تأكيد تسجيل صرف المتبقي</button></form>');
}
async function saveSalaryDifferencePayment(event){
 event.preventDefault();if(!unlocked||salaryRevisionSaving||closedPayoutSaving||document.body.inert)return;
 const f=event.target,s=salaryRevisionContext(f.dataset.salaryWorker,f.dataset.salaryMonth);
 if(!s||!s.revisions.length)return;
 const gross=Number(f.elements.gross.value),date=f.elements.date.value;
 if(!Number.isSafeInteger(gross)||gross<=0||gross>s.c.remaining||!/^\d{4}-\d{2}-\d{2}$/.test(date)
  ||new Date(date+'T12:00:00Z').toJSON()?.slice(0,10)!==date||date<s.month+'-01'||date>payrollBaghdadDay())return alert('راجع المبلغ وتاريخ الدفع الفعلي.');
 const amount=gross;
 if(!confirm('تسجيل '+fmt(amount)+' نقد مدفوع عن راتب '+s.month+'؟'))return;
 const op={id:crypto.randomUUID(),worker:s.worker,type:'paid',amount,date,payrollMonth:s.month,
  ...(s.row?{workerMonthPayout:true}:{}),payrollGroup:'workers',payrollName:s.row?.name||s.w.name,
  note:'صرف فرق الراتب المصحّح'};
 op.paidStatementV1=workerPaidSlipStatement(s.row||s.w,op,{...s.c,paid:s.c.paid+amount,remaining:s.c.remaining-amount},
  [...monthOpsForPeriod(s.worker,s.month),op]);
 salaryRevisionSaving=true;
 try{
  if(await commitPayrollChange({...db,ops:[...db.ops,op]})){
   render();openSalaryRevisionSummary(s.worker,s.month);
  }
 }finally{salaryRevisionSaving=false;}
}

let payrollDeficitSaving=false;
function payrollDeficitForMonth(worker,month){
 const entry=(db.workerPayrollDeficitsV1||[]).find(x=>x.worker===worker&&x.month===month);
 return Number.isSafeInteger(entry?.amount)&&entry.amount>0?entry.amount:0;
}
function payrollDeficitBadge(c){
 return c.carriedDeficit?'<p class="muted">عجز مرحّل للمدوّر: '+fmt(c.carriedDeficit)+'</p>':'';
}
function payrollDeficitButton(worker,month,c){
 if(payrollDeficitForMonth(worker,month)||Math.round(c.remaining)>=0||
 !db.workers.some(w=>w.id===worker&&!w.delivery))return '';
 return '<button type="button"'+salaryRevisionDataAttr(worker,month)+' onclick="openPayrollDeficit(this.dataset.salaryWorker,this.dataset.salaryMonth)">ترحيل العجز للمدوّر</button>';
}
function payrollDeficitState(worker,month){
 const s=salaryRevisionContext(worker,month);
 if(!s?.w||s.w.delivery||!db.workers.includes(s.w)||payrollDeficitForMonth(worker,month))return null;
 const amount=-Math.round(s.c.remaining),balance=Number(s.w.carriedBalance??0);
 if(!Number.isSafeInteger(amount)||amount<=0||!Number.isSafeInteger(balance)||balance<0||!Number.isSafeInteger(balance+amount))return null;
 return {...s,amount,balance};
}
function openPayrollDeficit(worker,month){
 const s=payrollDeficitState(worker,month);
 if(!s)return alert('ماكو عجز متاح للترحيل، أو هذا الشهر مترحّل سابقاً.');
 modal('<div class="between"><h2>ترحيل العجز للمدوّر · '+esc(s.w.name)+'</h2><button onclick="closeModal()">إلغاء ×</button></div>'+
 '<p>شهر الراتب: '+esc(s.month)+' · العجز على العامل: '+fmt(s.amount)+'</p>'+
 '<p>المدوّر الحالي: '+fmt(s.balance)+' · بعد الترحيل: '+fmt(s.balance+s.amount)+'</p>'+
 '<p class="muted">هذا نقل للعجز من كشف هذا الشهر، مو صرف أو مصروف جديد. القسط الشهري ما يتغيّر.</p>'+
 '<form'+salaryRevisionDataAttr(worker,month)+' data-deficit="'+s.amount+'" data-balance="'+s.balance+'" onsubmit="savePayrollDeficit(event)">'+
 '<label><input name="confirmed" type="checkbox" required style="width:auto"> تأكدت أن العجز على العامل وما أضفته للمدوّر يدوياً.</label>'+
 '<button class="primary" type="submit">تأكيد ترحيل العجز</button></form>');
}
async function savePayrollDeficit(event){
 event.preventDefault();if(!unlocked||payrollDeficitSaving||document.body.inert)return;
 const form=event.target,s=payrollDeficitState(form.dataset.salaryWorker,form.dataset.salaryMonth);
 if(!s||!form.elements.confirmed.checked||Number(form.dataset.deficit)!==s.amount||Number(form.dataset.balance)!==s.balance)
  return alert('العجز أو المدوّر تغيّر، أو تم ترحيل العجز سابقاً. افتح الكشف وراجعه.');
 const entry={id:crypto.randomUUID(),worker:s.worker,month:s.month,amount:s.amount,balanceBefore:s.balance,
  date:payrollBaghdadDay(),at:new Date().toISOString()};
 const workers=db.workers.map(w=>w===s.w?{...w,carriedBalance:s.balance+s.amount}:w);
 payrollDeficitSaving=true;
 try{
  if(await commitPayrollChange({...db,workers,workerPayrollDeficitsV1:[...(db.workerPayrollDeficitsV1||[]),entry]})){
   closeModal();render();alert('تم ترحيل '+fmt(s.amount)+' للمدوّر عن '+s.month+'.');
  }
 }finally{payrollDeficitSaving=false;}
}

// Read-only list; the original confirmation handler is the only path that records a transfer.
let payrollDeficitListMonth='';
function currentPayrollDeficitListMonth(){
 const now=payrollBaghdadDay().slice(0,7);
 return payrollDeficitListMonth||(/^\d{4}-(0[1-9]|1[0-2])$/.test(period)&&period<=now?period:now);
}
function payrollDeficitListRows(month){
 if(!unlocked)return '';
 const closed=workerCloseRecord(month);
 const known=new Set(closed?.rows.map(r=>r.worker)||(db.ops||[]).filter(op=>operationMonth(op)===month).map(op=>op.worker));
 const rows=db.workers.filter(w=>!w.delivery&&(known.has(w.id)||eligibleInMonth(w,month)))
  .map(w=>payrollDeficitState(w.id,month)).filter(Boolean)
  .sort((a,b)=>compareWorkerDisplay(a.w,b.w));
 if(!rows.length)return '<p class="muted">ماكو عجز غير مرحّل للعمال بهالشهر.</p>';
 return '<p class="muted">عدد العمال: '+rows.length+' · مجموع العجز غير المرحّل: '+fmt(rows.reduce((total,s)=>total+s.amount,0))+'</p>'+
  rows.map(s=>'<div class="item between"><div><strong>'+esc(s.row?.name||s.w.name)+'</strong>'+
   '<div>العجز: '+fmt(s.amount)+'</div><div class="muted">المدوّر قبل الترحيل: '+fmt(s.balance)+'</div></div>'+
   payrollDeficitButton(s.worker,month,s.c)+'</div>').join('');
}
function payrollDeficitListPanel(){
 const month=currentPayrollDeficitListMonth(),now=payrollBaghdadDay().slice(0,7);
 return '<section class="panel no-print" id="payrollDeficitList"><h2>قائمة عجز الرواتب</h2>'+
  '<label for="payrollDeficitMonth">شهر العجز</label><input type="month" id="payrollDeficitMonth" max="'+esc(now)+'" value="'+esc(month)+'" onchange="changePayrollDeficitListMonth(this)">'+
  '<div id="payrollDeficitListResults" aria-live="polite">'+payrollDeficitListRows(month)+'</div></section>';
}
function changePayrollDeficitListMonth(input){
 const month=input.value,now=payrollBaghdadDay().slice(0,7);
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month>now){
  input.value=currentPayrollDeficitListMonth();return;
 }
 payrollDeficitListMonth=month;
 const results=$('payrollDeficitListResults');
 if(results)results.innerHTML=payrollDeficitListRows(month);
}
