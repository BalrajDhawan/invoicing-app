// Memory smoke test used for docs/INFRA.md: run the image with docker run -m 512m (Render free settings), then:
//   npx tsx scripts/memory-smoke.mts   (API base via MEM_API, default http://localhost:3100/api)
const API = process.env.MEM_API ?? 'http://localhost:3100/api';
const r = await fetch(API+'/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:`m${Date.now()}@x.com`,password:'password123',businessName:'Mem',stateCode:'27'})});
const cookie=(r.headers.get('set-cookie')??'').split(';')[0];
await fetch(API+'/plan',{method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({planCode:'pro'})});
const c=await (await fetch(API+'/customers',{method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({name:'राम ट्रेडर्स',stateCode:'29'})})).json();
const N=300; const t=performance.now(); let ok=0;
await Promise.all(Array.from({length:N},(_,i)=>fetch(API+'/invoices',{method:'POST',headers:{'content-type':'application/json',cookie,'idempotency-key':'mem-'+Date.now()+'-'+i},body:JSON.stringify({customerId:c.id,lines:[{description:'बासमती चावल 5kg',quantity:2,unitPricePaise:64900,gstRateBp:500},{description:'LED bulb',quantity:3,unitPricePaise:9900,gstRateBp:1800}]})}).then(r=>{if(r.status===201)ok++;return r.text()})));
console.log(`${ok}/${N} created in ${Math.round(performance.now()-t)} ms`);
