import { observedBlobBytesSchema } from '../../packages/shared/system-one.ts';

type File = {path:string;sha256:string;bytes:number};
type Source = {
  kind:string;localPath?:string;unknownReason?:string;
  blobBytes?:{protocol:string;sha256:string;bytes:number};
};

/** A content identity has no path authority. Identical copies are ambiguous. */
export function observedBlobFile(source:Source,files:readonly File[]){
  const identity=observedBlobBytesSchema.safeParse(source.blobBytes);
  if(!identity.success||source.kind!=='image')
    return {reason:'BLOB_BYTE_IDENTITY_INVALID'} as const;
  const matches=files.filter(file=>/\.png$/iu.test(file.path)&&
    file.sha256===identity.data.sha256&&file.bytes===identity.data.bytes);
  if(matches.length!==1)return {reason:matches.length?'BLOB_BYTE_IDENTITY_AMBIGUOUS':'BLOB_BYTES_NOT_IN_SNAPSHOT'} as const;
  return {file:matches[0]} as const;
}

export function blobPngDimensionsMatch(bytes:Uint8Array,intrinsic:{width:number;height:number}){
  if(bytes.byteLength<24||!bytes.subarray(0,8).every((v,i)=>v===[137,80,78,71,13,10,26,10][i])||
    !bytes.subarray(12,16).every((v,i)=>v===[73,72,68,82][i]))return false;
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  return view.getUint32(16)===intrinsic.width&&view.getUint32(20)===intrinsic.height;
}
