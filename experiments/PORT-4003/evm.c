// evm.c - freestanding Prague/Cancun EVM for a wasm32 host. Original work.
// State, journal, frames, logs and gas live here. The host supplies keccak256,
// precompiles and block hashes from established libraries (no crypto in this file).
typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;
typedef long long i64;
typedef u64 ua64 __attribute__((aligned(1)));
typedef u32 ua32 __attribute__((aligned(1)));
typedef struct { u64 w[4]; } u256; // little-endian limbs
#include <wasm_simd128.h>

#define IMPORT(n) __attribute__((import_module("env"), import_name(#n)))
#define EXPORT(n) __attribute__((export_name(#n)))
#define INLINE static inline __attribute__((always_inline))
IMPORT(keccak) void host_keccak(const u8 *in, u32 len, u8 *out);
// Returns gas used, -1 for a failed precompile, -2 when the host cannot run it.
IMPORT(precompile) i64 host_precompile(u32 id, const u8 *in, u32 len, i64 gas, u8 *out, u32 *outLen);
IMPORT(blockhash) void host_blockhash(u64 number, u8 *out);

void *memcpy(void *d, const void *s, unsigned long n) { __builtin_memcpy(d, s, n); return d; }
void *memmove(void *d, const void *s, unsigned long n) { __builtin_memmove(d, s, n); return d; }
void *memset(void *d, int c, unsigned long n) { __builtin_memset(d, c, n); return d; }
static int eq(const void *a, const void *b, u32 n) {
	const u8 *x = a, *y = b;
	while (n--) if (*x++ != *y++) return 0;
	return 1;
}

// ---------------------------------------------------------------- errors
enum { OK = 0, REVERT = 1, E_GAS, E_OP, E_UNDER, E_OVER, E_JUMP, E_STATIC, E_RDATA, E_CODE, E_COLLIDE, E_PRECOMPILE };
// Limits of this engine (not of the protocol). The host must throw on these.
enum { ENG_MEM = 1, ENG_TMP, ENG_LOG, ENG_RDATA, ENG_HEAP, ENG_PRECOMPILE };
static u32 engineErr;

// ---------------------------------------------------------------- regions
#define PAGE 65536u
#define IO_CAP (4u << 20)
#define RD_CAP (16u << 20)
#define LOG_CAP (32u << 20)
#define TMP_CAP (64u << 20)
#define EVMMEM_CAP (256u << 20)
#define MAX_FRAMES 1025
static u8 io[IO_CAP + 64] __attribute__((aligned(16)));
static u8 rd[RD_CAP] __attribute__((aligned(16)));
static u8 logbuf[LOG_CAP] __attribute__((aligned(16)));
static u8 tmp[TMP_CAP] __attribute__((aligned(16)));
static u8 evmmem[EVMMEM_CAP] __attribute__((aligned(16)));
static u256 stacks[MAX_FRAMES * 1024 + 8] __attribute__((aligned(16)));
static u32 rdLen, logPos, logCount, tmpPos;
extern u8 __heap_base;
static u32 heapPos;

static void *heap(u32 n) {
	if (!heapPos) heapPos = ((u32)&__heap_base + 15) & ~15u;
	n = (n + 15) & ~15u;
	u64 end = (u64)heapPos + n;
	u64 have = (u64)__builtin_wasm_memory_size(0) * PAGE;
	if (end > have) {
		u32 pages = (u32)((end - have + PAGE - 1) / PAGE);
		if (end > 0xfff00000ull || __builtin_wasm_memory_grow(0, pages) == (unsigned long)-1) {
			engineErr = ENG_HEAP;
			__builtin_trap();
		}
	}
	void *p = (void *)heapPos;
	heapPos = (u32)end;
	return p;
}

// Segmented vectors: stable pointers, truncatable, no copying on growth.
#define SEG_BITS 10
#define SEG_N (1u << SEG_BITS)
typedef struct { u8 *seg[1 << 15]; u32 n; } Vec;
static void *vat(Vec *v, u32 size, u32 i) { return v->seg[i >> SEG_BITS] + (i & (SEG_N - 1)) * size; }
static void *vpush(Vec *v, u32 size) {
	u32 s = v->n >> SEG_BITS;
	if (s >= (1 << 15)) { engineErr = ENG_HEAP; __builtin_trap(); }
	if (!v->seg[s]) v->seg[s] = heap(size * SEG_N);
	void *p = vat(v, size, v->n++);
	memset(p, 0, size);
	return p;
}

// ---------------------------------------------------------------- 256-bit words
INLINE u256 U(u64 x) { u256 r = {{x, 0, 0, 0}}; return r; }
INLINE int isz(const u256 *a) { return (a->w[0] | a->w[1] | a->w[2] | a->w[3]) == 0; }
INLINE int same(const u256 *a, const u256 *b) {
	return ((a->w[0] ^ b->w[0]) | (a->w[1] ^ b->w[1]) | (a->w[2] ^ b->w[2]) | (a->w[3] ^ b->w[3])) == 0;
}
INLINE int lt(const u256 *a, const u256 *b) {
	for (int i = 3; i > 0; i--) if (a->w[i] != b->w[i]) return a->w[i] < b->w[i];
	return a->w[0] < b->w[0];
}
INLINE int neg(const u256 *a) { return a->w[3] >> 63; }
INLINE int slt(const u256 *a, const u256 *b) { return neg(a) != neg(b) ? neg(a) : lt(a, b); }
INLINE int fits64(const u256 *a) { return (a->w[1] | a->w[2] | a->w[3]) == 0; }
INLINE int fits32(const u256 *a) { return ((a->w[0] >> 32) | a->w[1] | a->w[2] | a->w[3]) == 0; }
#define REV(v) wasm_i8x16_shuffle(v, v, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0)
INLINE void load(u256 *r, const u8 *p) {
	v128_t hi = wasm_v128_load(p), lo = wasm_v128_load(p + 16);
	wasm_v128_store(&r->w[0], REV(lo));
	wasm_v128_store(&r->w[2], REV(hi));
}
INLINE void store(u8 *p, const u256 *a) {
	v128_t lo = wasm_v128_load(&a->w[0]), hi = wasm_v128_load(&a->w[2]);
	wasm_v128_store(p, REV(hi));
	wasm_v128_store(p + 16, REV(lo));
}
static void loadN(u256 *r, const u8 *p, u32 n) {
	u8 b[32] = {0};
	memcpy(b + 32 - n, p, n);
	load(r, b);
}
INLINE u256 add(const u256 *a, const u256 *b) {
	u256 r;
	u64 c = 0;
	for (int i = 0; i < 4; i++) {
		u64 s = a->w[i] + b->w[i], t = s + c;
		c = (s < a->w[i]) | (t < s);
		r.w[i] = t;
	}
	return r;
}
INLINE u256 sub(const u256 *a, const u256 *b) {
	u256 r;
	u64 c = 0;
	for (int i = 0; i < 4; i++) {
		u64 s = a->w[i] - b->w[i], t = s - c;
		c = (a->w[i] < b->w[i]) | (s < c);
		r.w[i] = t;
	}
	return r;
}
INLINE u64 mulw(u64 a, u64 b, u64 *hi) {
	u64 al = (u32)a, ah = a >> 32, bl = (u32)b, bh = b >> 32;
	u64 ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
	u64 m = (ll >> 32) + (u32)lh + (u32)hl;
	*hi = hh + (lh >> 32) + (hl >> 32) + (m >> 32);
	return (m << 32) | (u32)ll;
}
// Full product into n limbs (n = 4 truncates).
static void mulN(const u256 *a, const u256 *b, u64 *r, int n) {
	for (int i = 0; i < n; i++) r[i] = 0;
	for (int i = 0; i < 4; i++) {
		if (!a->w[i]) continue;
		u64 c = 0;
		for (int j = 0; j < 4 && i + j < n; j++) {
			u64 hi, lo = mulw(a->w[i], b->w[j], &hi);
			lo += c; hi += lo < c;
			r[i + j] += lo; hi += r[i + j] < lo;
			c = hi;
		}
		if (i + 4 < n) r[i + 4] = c;
	}
}
static u256 mul(const u256 *a, const u256 *b) {
	u256 r;
	mulN(a, b, r.w, 4);
	return r;
}
// Schoolbook long division on 32-bit digits (Knuth TAOCP 4.3.1, algorithm D).
// num has nn digits; quotient (nn digits, optional) and remainder.
static void divmod(const u32 *num, int nn, const u256 *den, u32 *q, u256 *rem) {
	u32 v[8], u[17];
	const u32 *d = (const u32 *)den->w;
	int n = 8;
	while (n && !d[n - 1]) n--;
	if (q) for (int i = 0; i < nn; i++) q[i] = 0;
	*rem = U(0);
	u32 *r = (u32 *)rem->w;
	if (!n) return;
	if (n == 1) {
		u64 c = 0;
		for (int i = nn - 1; i >= 0; i--) {
			c = (c << 32) | num[i];
			if (q) q[i] = (u32)(c / d[0]);
			c %= d[0];
		}
		r[0] = (u32)c;
		return;
	}
	int s = __builtin_clz(d[n - 1]);
	for (int i = n - 1; i >= 0; i--) v[i] = (d[i] << s) | (i && s ? d[i - 1] >> (32 - s) : 0);
	u[nn] = s ? num[nn - 1] >> (32 - s) : 0;
	for (int i = nn - 1; i >= 0; i--) u[i] = (num[i] << s) | (i && s ? num[i - 1] >> (32 - s) : 0);
	for (int j = nn - n; j >= 0; j--) {
		u64 t = ((u64)u[j + n] << 32) | u[j + n - 1];
		u64 qh = t / v[n - 1], rh = t % v[n - 1];
		while (qh >> 32 || qh * v[n - 2] > ((rh << 32) | u[j + n - 2])) {
			qh--; rh += v[n - 1];
			if (rh >> 32) break;
		}
		i64 b = 0;
		u64 c = 0;
		for (int i = 0; i < n; i++) {
			u64 p = qh * v[i] + c;
			c = p >> 32;
			i64 x = (i64)u[i + j] - b - (i64)(u32)p;
			u[i + j] = (u32)x;
			b = x < 0;
		}
		i64 x = (i64)u[j + n] - b - (i64)c;
		u[j + n] = (u32)x;
		if (x < 0) {
			qh--;
			u64 k = 0;
			for (int i = 0; i < n; i++) { k += (u64)u[i + j] + v[i]; u[i + j] = (u32)k; k >>= 32; }
			u[j + n] += (u32)k;
		}
		if (q) q[j] = (u32)qh;
	}
	for (int i = 0; i < n; i++) r[i] = (u[i] >> s) | (s ? (u32)((u64)u[i + 1] << (32 - s)) : 0);
}
static void udivrem(const u256 *a, const u256 *b, u256 *q, u256 *r) {
	if (isz(b)) { *q = *r = U(0); return; }
	if (fits64(a) && fits64(b)) { u64 x = a->w[0], y = b->w[0]; *q = U(x / y); *r = U(x % y); return; }
	u256 qq, rr;
	divmod((const u32 *)a->w, 8, b, (u32 *)qq.w, &rr);
	*q = qq; *r = rr;
}
INLINE u256 negate(const u256 *a) { u256 z = U(0); return sub(&z, a); }
static u256 shl(const u256 *a, u32 n) {
	u256 r = U(0);
	u32 k = n >> 6, s = n & 63;
	for (int i = 3; i >= (int)k; i--) r.w[i] = (a->w[i - k] << s) | (s && i > (int)k ? a->w[i - k - 1] >> (64 - s) : 0);
	return r;
}
static u256 shr(const u256 *a, u32 n, u64 fill) {
	u256 r;
	u32 k = n >> 6, s = n & 63;
	for (u32 i = 0; i < 4; i++) {
		u64 lo = i + k < 4 ? a->w[i + k] : fill, hi = i + k + 1 < 4 ? a->w[i + k + 1] : fill;
		r.w[i] = s ? (lo >> s) | (hi << (64 - s)) : lo;
	}
	return r;
}

// ---------------------------------------------------------------- keccak memo
// Solidity mapping slots hash 64 bytes, dynamic arrays hash 32: remember recent ones.
typedef struct { u8 in[64], out[32]; u32 len; } Memo;
static Memo memo[4096];
static void keccak(const u8 *p, u32 n, u8 *out) {
	if (n != 64 && n != 32) { host_keccak(p, n, out); return; }
	u64 h = n;
	for (u32 i = 0; i < n; i += 8) h = (h ^ *(const ua64 *)(p + i)) * 0x9E3779B97F4A7C15ull, h ^= h >> 29;
	Memo *m = &memo[(h >> 17) & 4095];
	if (m->len != n || !eq(m->in, p, n)) {
		u8 in[64];
		memcpy(in, p, n);
		host_keccak(in, n, m->out);
		memcpy(m->in, in, n);
		m->len = n;
	}
	memcpy(out, m->out, 32);
}

// ---------------------------------------------------------------- world state
typedef struct { u32 code, jd, len, hashed; u8 hash[32]; } Code;
typedef struct {
	u256 bal; u64 nonce;
	u8 addr[20];
	u32 code; // 1-based index into codes, 0 = none
	u32 warm, created, doomed, incarn, next;
} Acct;
typedef struct { u256 key, val, orig, tval; u32 acct, incarn, warm, torig, tepoch, next; } Slot;
typedef struct { u256 old; u32 type, ref, aux, pad; } Undo;
static Vec accts, slots, undo, codes;
static u32 *acctIx, *slotIx, acctCap, slotCap; // chained hash heads, 1-based
static u32 epoch = 1;
static u8 *codeSeg[8192];
static u32 codeSegI, codeSegPos;
#define CODESEG (1u << 20)
#define A(i) ((Acct *)vat(&accts, sizeof(Acct), i))
#define S(i) ((Slot *)vat(&slots, sizeof(Slot), i))
enum { J_BAL, J_NONCE, J_CODE, J_WARM_A, J_WARM_S, J_VAL, J_TVAL, J_CREATED, J_DOOM, J_INCARN };

static Undo *note(u32 type, u32 ref) {
	Undo *j = vpush(&undo, sizeof(Undo));
	j->type = type; j->ref = ref;
	return j;
}
static u32 hAddr(const u8 *a) {
	u64 h = *(const ua64 *)(a + 4) ^ *(const ua64 *)(a + 12) * 31 ^ *(const ua32 *)a;
	h *= 0x9E3779B97F4A7C15ull;
	return (u32)(h >> 32);
}
static u32 hSlot(u32 a, const u256 *k) {
	u64 h = (k->w[0] ^ k->w[1] * 3 ^ k->w[2] * 5 ^ k->w[3] * 7 ^ (u64)a << 40) * 0x9E3779B97F4A7C15ull;
	return (u32)(h >> 32) ^ (u32)h;
}
// Insertion order is preserved per chain, so truncation is popping chain heads.
static void grow(int isSlot) {
	u32 n = isSlot ? slots.n : accts.n, **ix = isSlot ? &slotIx : &acctIx, *cap = isSlot ? &slotCap : &acctCap;
	if (n < *cap) return;
	*cap = *cap ? *cap * 2 : 1024;
	*ix = heap(*cap * 4);
	memset(*ix, 0, *cap * 4);
	for (u32 i = 0; i < n; i++) {
		u32 h = (isSlot ? hSlot(S(i)->acct, &S(i)->key) : hAddr(A(i)->addr)) & (*cap - 1);
		if (isSlot) S(i)->next = (*ix)[h]; else A(i)->next = (*ix)[h];
		(*ix)[h] = i + 1;
	}
}
static u32 acctOf(const u8 *addr) {
	u32 h = hAddr(addr);
	if (acctCap) for (u32 i = acctIx[h & (acctCap - 1)]; i; i = A(i - 1)->next) if (eq(A(i - 1)->addr, addr, 20)) return i - 1;
	grow(0);
	u32 i = accts.n;
	Acct *a = vpush(&accts, sizeof(Acct));
	memcpy(a->addr, addr, 20);
	h &= acctCap - 1;
	a->next = acctIx[h];
	acctIx[h] = i + 1;
	return i;
}
static u32 slotOf(u32 acct, const u256 *key) {
	u32 h = hSlot(acct, key), inc = A(acct)->incarn;
	if (slotCap) for (u32 i = slotIx[h & (slotCap - 1)]; i; i = S(i - 1)->next) {
		Slot *s = S(i - 1);
		if (s->acct == acct && same(&s->key, key) && s->incarn == inc) return i - 1;
	}
	grow(1);
	u32 i = slots.n;
	Slot *s = vpush(&slots, sizeof(Slot));
	s->acct = acct; s->key = *key; s->incarn = inc;
	h &= slotCap - 1;
	s->next = slotIx[h];
	slotIx[h] = i + 1;
	return i;
}
static void setBal(u32 a, u256 v) { note(J_BAL, a)->old = A(a)->bal; A(a)->bal = v; }
static void setNonce(u32 a, u64 v) { note(J_NONCE, a)->old = U(A(a)->nonce); A(a)->nonce = v; }
static void setCodeIx(u32 a, u32 c) { note(J_CODE, a)->aux = A(a)->code; A(a)->code = c; }
static void setVal(u32 s, const u256 *v) { note(J_VAL, s)->old = S(s)->val; S(s)->val = *v; }
static void rollback(u32 to) {
	while (undo.n > to) {
		Undo *j = vat(&undo, sizeof(Undo), --undo.n);
		switch (j->type) {
		case J_BAL: A(j->ref)->bal = j->old; break;
		case J_NONCE: A(j->ref)->nonce = j->old.w[0]; break;
		case J_CODE: A(j->ref)->code = j->aux; break;
		case J_WARM_A: A(j->ref)->warm = j->aux; break;
		case J_WARM_S: S(j->ref)->warm = j->aux; break;
		case J_VAL: S(j->ref)->val = j->old; break;
		case J_TVAL: S(j->ref)->tval = j->old; S(j->ref)->tepoch = j->aux; break;
		case J_CREATED: A(j->ref)->created = j->aux; break;
		case J_DOOM: A(j->ref)->doomed = j->aux; break;
		case J_INCARN: A(j->ref)->incarn = j->aux; break;
		}
	}
}
INLINE int warmA(u32 a) {
	Acct *x = A(a);
	if (x->warm == epoch) return 1;
	note(J_WARM_A, a)->aux = x->warm;
	x->warm = epoch;
	return 0;
}
static int warmS(u32 s) {
	Slot *x = S(s);
	if (x->warm == epoch) return 1;
	note(J_WARM_S, s)->aux = x->warm;
	x->warm = epoch;
	return 0;
}
INLINE int emptyA(u32 a) { Acct *x = A(a); return !x->nonce && !x->code && isz(&x->bal); }

static void analyze(const u8 *c, u32 len, u8 *jd) {
	memset(jd, 0, len / 8 + 1);
	for (u32 i = 0; i < len; i++) {
		if (c[i] == 0x5b) jd[i >> 3] |= 1 << (i & 7);
		else if (c[i] >= 0x60 && c[i] <= 0x7f) i += c[i] - 0x5f;
	}
}
#define PAD 48
static u32 addCode(const u8 *p, u32 len) {
	if (!len) return 0;
	u32 need = (len + PAD + len / 8 + 1 + 15) & ~15u;
	u32 room = need > CODESEG ? need : CODESEG;
	if (codeSegPos + need > CODESEG && codeSegPos) { codeSegI++; codeSegPos = 0; }
	if (codeSegI >= 8192 || need > CODESEG) { engineErr = ENG_HEAP; __builtin_trap(); }
	if (!codeSeg[codeSegI]) codeSeg[codeSegI] = heap(room);
	u8 *d = codeSeg[codeSegI] + codeSegPos;
	codeSegPos += need;
	memcpy(d, p, len);
	memset(d + len, 0, PAD);
	analyze(d, len, d + len + PAD);
	Code *c = vpush(&codes, sizeof(Code));
	c->code = (u32)d; c->jd = (u32)(d + len + PAD); c->len = len;
	return codes.n;
}
#define C(i) ((Code *)vat(&codes, sizeof(Code), (i) - 1))
static const u8 EMPTY_HASH[32] = {0xc5,0xd2,0x46,0x01,0x86,0xf7,0x23,0x3c,0x92,0x7e,0x7d,0xb2,0xdc,0xc7,0x03,0xc0,
	0xe5,0x00,0xb6,0x53,0xca,0x82,0x27,0x3b,0x7b,0xfa,0xd8,0x04,0x5d,0x85,0xa4,0x70};
static const u8 *codeHash(u32 a) {
	u32 c = A(a)->code;
	if (!c) return EMPTY_HASH;
	if (!C(c)->hashed) { host_keccak((u8 *)C(c)->code, C(c)->len, C(c)->hash); C(c)->hashed = 1; }
	return C(c)->hash;
}

// ---------------------------------------------------------------- environment
typedef struct {
	u256 number, time, baseFee, gasLimit, prevrandao, chainId, blobBaseFee, gasPrice, value;
	u8 coinbase[20], origin[20], to[20];
	u32 isCreate, dataLen, noFee, prague;
	i64 gas;
	// results
	u32 status, err, engineErr, rdPtr, rdLen, logPtr, logBytes, logCount, chainLen, chainPtr;
	i64 gasUsed;
	i64 refund;
	u8 created[20];
	u32 failErr, trailPtr, trailLen;
} Env;
static Env env;

typedef struct {
	u8 caller[20];
	u32 self, codeAcct, isInit, isStatic;
	u256 value;
	const u8 *code, *jd, *input;
	u32 codeLen, inputLen, pc;
	i64 gas;
	u256 *base, *sp;
	u8 *mem;
	u32 msize, serial;
	u32 outOff, outLen; // where the caller wants our output
	u32 jmark, logmark, logcmark, tmpmark;
	i64 refundmark;
} Frame;
static Frame frames[MAX_FRAMES];
static i64 refund;

// Origin of the failure that ended the transaction, as a chain of call sites.
typedef struct { u8 addr[20]; u32 code, codeLen, pc, isInit; } Site;
static Site chain[MAX_FRAMES];
// Recent jump sites. The optimizer merges revert blocks, so the pc of a REVERT can map to
// the wrong statement; the branch that led there does not lie.
#define TRAIL 64
static struct { u32 frame, pc; } trail[TRAIL];
static u32 trailPos, frameSerial, trailOut[TRAIL], trailN;
static void saveTrail(u32 serial) {
	trailN = 0;
	for (u32 i = 1; i <= TRAIL && i <= trailPos; i++) {
		u32 k = (trailPos - i) & (TRAIL - 1);
		if (trail[k].frame == serial) trailOut[trailN++] = trail[k].pc;
	}
}
static u32 failValid, failDepth, failOrigin, failErr;

typedef struct { u8 gas, in, out; } Op; // static gas, pops, pushes; gas 255 = undefined
#define X {255, 0, 0}
static const Op ops[256] = {
	{0,0,0},{3,2,1},{5,2,1},{3,2,1},{5,2,1},{5,2,1},{5,2,1},{5,2,1},{8,3,1},{8,3,1},{10,2,1},{5,2,1},X,X,X,X,
	{3,2,1},{3,2,1},{3,2,1},{3,2,1},{3,2,1},{3,1,1},{3,2,1},{3,2,1},{3,2,1},{3,1,1},{3,2,1},{3,2,1},{3,2,1},{3,2,1},X,X,
	{30,2,1},X,X,X,X,X,X,X,X,X,X,X,X,X,X,X,
	{2,0,1},{0,1,1},{2,0,1},{2,0,1},{2,0,1},{3,1,1},{2,0,1},{3,3,0},{2,0,1},{3,3,0},{2,0,1},{0,1,1},{0,4,0},{2,0,1},{3,3,0},{0,1,1},
	{20,1,1},{2,0,1},{2,0,1},{2,0,1},{2,0,1},{2,0,1},{2,0,1},{5,0,1},{2,0,1},{3,1,1},{2,0,1},X,X,X,X,X,
	{2,1,0},{3,1,1},{3,2,0},{3,2,0},{0,1,1},{0,2,0},{8,1,0},{10,2,0},{2,0,1},{2,0,1},{2,0,1},{1,0,0},{100,1,1},{100,2,0},{3,3,0},{2,0,1},
#define P4 {3,0,1},{3,0,1},{3,0,1},{3,0,1}
	P4,P4,P4,P4,P4,P4,P4,P4,
	{3,1,2},{3,2,3},{3,3,4},{3,4,5},{3,5,6},{3,6,7},{3,7,8},{3,8,9},{3,9,10},{3,10,11},{3,11,12},{3,12,13},{3,13,14},{3,14,15},{3,15,16},{3,16,17},
	{3,2,2},{3,3,3},{3,4,4},{3,5,5},{3,6,6},{3,7,7},{3,8,8},{3,9,9},{3,10,10},{3,11,11},{3,12,12},{3,13,13},{3,14,14},{3,15,15},{3,16,16},{3,17,17},
	{0,2,0},{0,3,0},{0,4,0},{0,5,0},{0,6,0},X,X,X,X,X,X,X,X,X,X,X,
#define X16 X,X,X,X,X,X,X,X,X,X,X,X,X,X,X,X
	X16,X16,X16,X16,
	{0,3,1},{0,7,1},{0,7,1},{0,2,0},{0,6,1},{0,4,1},X,X,X,X,{0,6,1},X,X,{0,2,0},X,{0,1,0}
};

static u32 precompileId(const u8 *a) {
	for (int i = 0; i < 18; i++) if (a[i]) return 0;
	u32 id = a[18] << 8 | a[19];
	return id && id <= (env.prague ? 0x11 : 0x0a) ? id : 0;
}
static void addrOf(u8 *out, const u256 *x) { u8 b[32]; store(b, x); memcpy(out, b + 12, 20); }
static void transfer(u32 from, u32 to, const u256 *v) {
	if (isz(v)) return;
	setBal(from, sub(&A(from)->bal, v));
	setBal(to, add(&A(to)->bal, v));
}
static void createAddr(const u8 *from, u64 nonce, u8 *out) {
	u8 b[40], n[8], h[32];
	int k = 0;
	while (nonce) { n[k++] = (u8)nonce; nonce >>= 8; }
	u32 p = 0;
	b[p++] = 0xc0; b[p++] = 0x94;
	memcpy(b + p, from, 20); p += 20;
	if (!k) b[p++] = 0x80;
	else { if (k > 1 || n[0] >= 0x80) b[p++] = 0x80 + k; while (k) b[p++] = n[--k]; }
	b[0] += p - 1;
	host_keccak(b, p, h);
	memcpy(out, h + 12, 20);
}
// Prepare init code in the temporary region (padded and analyzed). 0 on overflow.
static int stageInit(Frame *f, const u8 *p, u32 len) {
	u32 need = (len + PAD + len / 8 + 1 + 15) & ~15u;
	f->tmpmark = tmpPos;
	if (tmpPos + need > TMP_CAP) { engineErr = ENG_TMP; return 0; }
	u8 *d = tmp + tmpPos;
	tmpPos += need;
	memcpy(d, p, len);
	memset(d + len, 0, PAD);
	analyze(d, len, d + len + PAD);
	f->code = d; f->jd = d + len + PAD; f->codeLen = len;
	return 1;
}
static void useCode(Frame *f, u32 acct) {
	static const u8 none[PAD + 1];
	u32 c = A(acct)->code;
	f->tmpmark = tmpPos;
	if (!c) { f->code = none; f->jd = none; f->codeLen = 0; return; }
	f->code = (u8 *)C(c)->code; f->jd = (u8 *)C(c)->jd; f->codeLen = C(c)->len;
}
static void site(u32 d) {
	Frame *f = &frames[d];
	memcpy(chain[d].addr, A(f->isInit ? f->self : f->codeAcct)->addr, 20);
	chain[d].code = (u32)f->code; chain[d].codeLen = f->codeLen; chain[d].pc = f->pc; chain[d].isInit = f->isInit;
}

// Executes frames[0]; returns its error code. Output is left in rd/rdLen.
static u32 run(void) {
	int d = 0;
	Frame *f;
	const u8 *code;
	u256 *sp, *base;
	u8 *mem;
	u32 pc, msize, err;
	i64 gas;

#define SAVE() (f->pc = pc, f->sp = sp, f->gas = gas, f->msize = msize)
#define LOADF() (f = &frames[d], code = f->code, sp = f->sp, base = f->base, mem = f->mem, pc = f->pc, msize = f->msize, gas = f->gas)
#define FAIL(e) do { err = (e); goto fail; } while (0)
#define USE(n) do { gas -= (i64)(n); if (gas < 0) FAIL(E_GAS); } while (0)
#define WORDS(n) (((u64)(n) + 31) >> 5)
// Charge and zero-fill expansion for [off, off+len) where both are u256 stack items.
#define EXPAND(o, l) do { \
	if (!isz(l)) { \
		if (!fits32(o) || !fits32(l)) FAIL(E_GAS); \
		u64 end_ = ((o)->w[0] + (l)->w[0] + 31) & ~31ull; \
		if (end_ > msize) { \
			u64 a_ = msize >> 5, b_ = end_ >> 5; \
			USE(3 * (b_ - a_) + b_ * b_ / 512 - a_ * a_ / 512); \
			if ((u32)(mem - evmmem) + end_ + 64 > EVMMEM_CAP) { engineErr = ENG_MEM; FAIL(E_GAS); } \
			memset(mem + msize, 0, (u32)end_ - msize); \
			msize = (u32)end_; \
		} \
	} } while (0)
#define EXPANDC(o, n) do { u256 l_ = U(n); EXPAND(o, &l_); } while (0)
#define NEXT continue

	LOADF();
	for (;;) {
		u8 op = code[pc];
		const Op *o = &ops[op];
		u32 h = (u32)(sp - base);
		pc++;
		if (o->gas == 255) FAIL(E_OP);
		if (h < o->in) FAIL(E_UNDER);
		if (h - o->in + o->out > 1024) FAIL(E_OVER);
		gas -= o->gas;
		if (gas < 0) FAIL(E_GAS);
		switch (op) {
		case 0x00: rdLen = 0; goto done;
		case 0x01: sp--; sp[-1] = add(&sp[0], &sp[-1]); NEXT;
		case 0x02: sp--; sp[-1] = mul(&sp[0], &sp[-1]); NEXT;
		case 0x03: sp--; sp[-1] = sub(&sp[0], &sp[-1]); NEXT;
		case 0x04: { u256 q, r; sp--; udivrem(&sp[0], &sp[-1], &q, &r); sp[-1] = q; NEXT; }
		case 0x06: { u256 q, r; sp--; udivrem(&sp[0], &sp[-1], &q, &r); sp[-1] = r; NEXT; }
		case 0x05: case 0x07: {
			sp--;
			int na = neg(&sp[0]), nb = neg(&sp[-1]);
			u256 a = na ? negate(&sp[0]) : sp[0], b = nb ? negate(&sp[-1]) : sp[-1], q, r;
			udivrem(&a, &b, &q, &r);
			if (op == 5) sp[-1] = na != nb ? negate(&q) : q;
			else sp[-1] = na ? negate(&r) : r;
			NEXT;
		}
		case 0x08: {
			sp -= 2;
			u256 s = add(&sp[1], &sp[0]), m = sp[-1];
			u64 n[5] = {s.w[0], s.w[1], s.w[2], s.w[3], lt(&s, &sp[1])};
			divmod((u32 *)n, 10, &m, 0, &sp[-1]);
			NEXT;
		}
		case 0x09: {
			sp -= 2;
			u64 n[8];
			u256 m = sp[-1];
			mulN(&sp[1], &sp[0], n, 8);
			divmod((u32 *)n, 16, &m, 0, &sp[-1]);
			NEXT;
		}
		case 0x0a: {
			sp--;
			u256 b = sp[0], e = sp[-1], r = U(1);
			int top = -1;
			for (int i = 3; i >= 0; i--) if (e.w[i]) { top = i * 64 + 63 - __builtin_clzll(e.w[i]); break; }
			USE(50 * (top / 8 + (top >= 0)));
			for (int i = top; i >= 0; i--) {
				r = mul(&r, &r);
				if (e.w[i >> 6] >> (i & 63) & 1) r = mul(&r, &b);
			}
			sp[-1] = r;
			NEXT;
		}
		case 0x0b: {
			sp--;
			if (fits64(&sp[0]) && sp[0].w[0] < 31) {
				u32 s = 248 - 8 * (u32)sp[0].w[0];
				u256 t = shl(&sp[-1], s);
				sp[-1] = shr(&t, s, neg(&t) ? ~0ull : 0);
			}
			NEXT;
		}
		case 0x10: sp--; sp[-1] = U(lt(&sp[0], &sp[-1])); NEXT;
		case 0x11: sp--; sp[-1] = U(lt(&sp[-1], &sp[0])); NEXT;
		case 0x12: sp--; sp[-1] = U(slt(&sp[0], &sp[-1])); NEXT;
		case 0x13: sp--; sp[-1] = U(slt(&sp[-1], &sp[0])); NEXT;
		case 0x14: sp--; sp[-1] = U(same(&sp[0], &sp[-1])); NEXT;
		case 0x15: sp[-1] = U(isz(&sp[-1])); NEXT;
		case 0x16: sp--; for (int i = 0; i < 4; i++) sp[-1].w[i] &= sp[0].w[i]; NEXT;
		case 0x17: sp--; for (int i = 0; i < 4; i++) sp[-1].w[i] |= sp[0].w[i]; NEXT;
		case 0x18: sp--; for (int i = 0; i < 4; i++) sp[-1].w[i] ^= sp[0].w[i]; NEXT;
		case 0x19: for (int i = 0; i < 4; i++) sp[-1].w[i] = ~sp[-1].w[i]; NEXT;
		case 0x1a: {
			sp--;
			u64 i = sp[0].w[0];
			sp[-1] = U(fits64(&sp[0]) && i < 32 ? sp[-1].w[3 - i / 8] >> (56 - 8 * (i % 8)) & 255 : 0);
			NEXT;
		}
		case 0x1b: sp--; sp[-1] = fits64(&sp[0]) && sp[0].w[0] < 256 ? shl(&sp[-1], (u32)sp[0].w[0]) : U(0); NEXT;
		case 0x1c: sp--; sp[-1] = fits64(&sp[0]) && sp[0].w[0] < 256 ? shr(&sp[-1], (u32)sp[0].w[0], 0) : U(0); NEXT;
		case 0x1d: {
			sp--;
			u64 fill = neg(&sp[-1]) ? ~0ull : 0;
			u256 all = {{fill, fill, fill, fill}};
			sp[-1] = fits64(&sp[0]) && sp[0].w[0] < 256 ? shr(&sp[-1], (u32)sp[0].w[0], fill) : all;
			NEXT;
		}
		case 0x20: {
			sp--;
			EXPAND(&sp[0], &sp[-1]);
			u32 n = (u32)sp[-1].w[0];
			USE(6 * WORDS(n));
			u8 out[32];
			keccak(mem + (n ? (u32)sp[0].w[0] : 0), n, out);
			load(&sp[-1], out);
			NEXT;
		}
		case 0x30: loadN(sp++, A(f->self)->addr, 20); NEXT;
		case 0x31: case 0x3b: case 0x3f: {
			u8 a[20];
			addrOf(a, &sp[-1]);
			u32 x = acctOf(a);
			USE(warmA(x) ? 100 : 2600);
			if (op == 0x31) sp[-1] = A(x)->bal;
			else if (op == 0x3b) sp[-1] = U(A(x)->code ? C(A(x)->code)->len : 0);
			else if (emptyA(x)) sp[-1] = U(0);
			else load(&sp[-1], codeHash(x));
			NEXT;
		}
		case 0x32: loadN(sp++, env.origin, 20); NEXT;
		case 0x33: loadN(sp++, f->caller, 20); NEXT;
		case 0x34: *sp++ = f->value; NEXT;
		case 0x35: {
			u64 at = sp[-1].w[0];
			if (!fits32(&sp[-1]) || at >= f->inputLen) sp[-1] = U(0);
			else if (at + 32 <= f->inputLen) load(&sp[-1], f->input + at);
			else {
				u8 b[32] = {0};
				memcpy(b, f->input + at, f->inputLen - (u32)at);
				load(&sp[-1], b);
			}
			NEXT;
		}
		case 0x36: *sp++ = U(f->inputLen); NEXT;
		case 0x38: *sp++ = U(f->codeLen); NEXT;
		case 0x3d: *sp++ = U(rdLen); NEXT;
		case 0x37: case 0x39: case 0x3c: case 0x3e: { // *COPY
			u32 x = 0;
			if (op == 0x3c) {
				u8 a[20];
				addrOf(a, --sp);
				x = acctOf(a);
				USE(warmA(x) ? 100 : 2600);
			}
			sp -= 3;
			u256 *dst = &sp[2], *src = &sp[1], *len = &sp[0];
			const u8 *from;
			u32 have;
			if (op == 0x37) from = f->input, have = f->inputLen;
			else if (op == 0x39) from = code, have = f->codeLen;
			else if (op == 0x3e) {
				from = rd, have = rdLen;
				if (!fits32(src) || !fits32(len) || src->w[0] + len->w[0] > rdLen) FAIL(E_RDATA);
			} else {
				u32 c = A(x)->code;
				from = c ? (u8 *)C(c)->code : 0, have = c ? C(c)->len : 0;
			}
			EXPAND(dst, len);
			u32 n = (u32)len->w[0];
			USE(3 * WORDS(n));
			if (n) {
				u32 at = fits32(src) && src->w[0] < have ? (u32)src->w[0] : have;
				u32 k = have - at < n ? have - at : n;
				u8 *to = mem + (u32)dst->w[0];
				memcpy(to, from + at, k);
				memset(to + k, 0, n - k);
			}
			NEXT;
		}
		case 0x3a: *sp++ = env.gasPrice; NEXT;
		case 0x40: {
			u256 *n = &sp[-1];
			if (!lt(n, &env.number) || env.number.w[0] - n->w[0] > 256) { *n = U(0); NEXT; }
			u8 b[32];
			host_blockhash(n->w[0], b);
			load(n, b);
			NEXT;
		}
		case 0x41: loadN(sp++, env.coinbase, 20); NEXT;
		case 0x42: *sp++ = env.time; NEXT;
		case 0x43: *sp++ = env.number; NEXT;
		case 0x44: *sp++ = env.prevrandao; NEXT;
		case 0x45: *sp++ = env.gasLimit; NEXT;
		case 0x46: *sp++ = env.chainId; NEXT;
		case 0x47: *sp++ = A(f->self)->bal; NEXT;
		case 0x48: *sp++ = env.baseFee; NEXT;
		case 0x49: sp[-1] = U(0); NEXT; // no blob transactions on the devnet
		case 0x4a: *sp++ = env.blobBaseFee; NEXT;
		case 0x50: sp--; NEXT;
		case 0x51: EXPANDC(&sp[-1], 32); load(&sp[-1], mem + (u32)sp[-1].w[0]); NEXT;
		case 0x52: EXPANDC(&sp[-1], 32); store(mem + (u32)sp[-1].w[0], &sp[-2]); sp -= 2; NEXT;
		case 0x53: EXPANDC(&sp[-1], 1); mem[(u32)sp[-1].w[0]] = (u8)sp[-2].w[0]; sp -= 2; NEXT;
		case 0x54: {
			u32 s = slotOf(f->self, &sp[-1]);
			USE(warmS(s) ? 100 : 2100);
			sp[-1] = S(s)->val;
			NEXT;
		}
		case 0x55: {
			if (f->isStatic) FAIL(E_STATIC);
			if (gas <= 2300) FAIL(E_GAS);
			sp -= 2;
			u32 i = slotOf(f->self, &sp[1]);
			Slot *s = S(i);
			if (s->torig != epoch) { s->orig = s->val; s->torig = epoch; }
			u256 *v = &sp[0];
			i64 cost = warmS(i) ? 0 : 2100;
			int z = isz(v);
			if (same(v, &s->val)) cost += 100;
			else if (same(&s->orig, &s->val)) {
				if (isz(&s->orig)) cost += 20000;
				else { cost += 2900; if (z) refund += 4800; }
			} else {
				cost += 100;
				if (!isz(&s->orig)) { if (isz(&s->val)) refund -= 4800; else if (z) refund += 4800; }
				if (same(&s->orig, v)) refund += isz(&s->orig) ? 19900 : 2800;
			}
			USE(cost);
			setVal(i, v);
			NEXT;
		}
		case 0x56: case 0x57: {
			u256 *t = &sp[-1];
			trail[trailPos++ & (TRAIL - 1)] = (__typeof__(trail[0])){f->serial, pc - 1};
			if (op == 0x57) { sp -= 2; if (isz(&sp[0])) NEXT; } else sp--;
			if (!fits32(t) || t->w[0] >= f->codeLen) FAIL(E_JUMP);
			u32 to = (u32)t->w[0];
			if (!(f->jd[to >> 3] >> (to & 7) & 1)) FAIL(E_JUMP);
			pc = to;
			NEXT;
		}
		case 0x58: *sp++ = U(pc - 1); NEXT;
		case 0x59: *sp++ = U(msize); NEXT;
		case 0x5a: *sp++ = U((u64)gas); NEXT;
		case 0x5b: NEXT;
		case 0x5c: {
			Slot *s = S(slotOf(f->self, &sp[-1]));
			sp[-1] = s->tepoch == epoch ? s->tval : U(0);
			NEXT;
		}
		case 0x5d: {
			if (f->isStatic) FAIL(E_STATIC);
			sp -= 2;
			u32 i = slotOf(f->self, &sp[1]);
			Undo *j = note(J_TVAL, i);
			j->old = S(i)->tval; j->aux = S(i)->tepoch;
			S(i)->tval = sp[0]; S(i)->tepoch = epoch;
			NEXT;
		}
		case 0x5e: {
			sp -= 3;
			u256 *hi = lt(&sp[2], &sp[1]) ? &sp[1] : &sp[2];
			EXPAND(hi, &sp[0]);
			u32 n = (u32)sp[0].w[0];
			USE(3 * WORDS(n));
			if (n) memmove(mem + (u32)sp[2].w[0], mem + (u32)sp[1].w[0], n);
			NEXT;
		}
		case 0x5f: *sp++ = U(0); NEXT;
		case 0x60: *sp++ = U(code[pc]); pc += 1; NEXT;
		case 0x61: *sp++ = U(code[pc] << 8 | code[pc + 1]); pc += 2; NEXT;
		case 0x62 ... 0x7f: { u32 n = op - 0x5f; loadN(sp++, code + pc, n); pc += n; NEXT; }
		case 0x80 ... 0x8f: sp[0] = sp[-1 - (op - 0x80)]; sp++; NEXT;
		case 0x90 ... 0x9f: { u256 *t = &sp[-2 - (op - 0x90)], x = sp[-1]; sp[-1] = *t; *t = x; NEXT; }
		case 0xa0 ... 0xa4: {
			if (f->isStatic) FAIL(E_STATIC);
			u32 k = op - 0xa0;
			sp -= 2 + k;
			u256 *off = &sp[1 + k], *len = &sp[k];
			EXPAND(off, len);
			u32 n = (u32)len->w[0];
			USE(375 + 375 * k + 8ull * n);
			// record: address(20) topics(u32) len(u32) pad(4) topics... data, 16-aligned
			u32 need = (32 + 32 * k + n + 15) & ~15u;
			if (logPos + need > LOG_CAP) { engineErr = ENG_LOG; FAIL(E_GAS); }
			u8 *p = logbuf + logPos;
			memcpy(p, A(f->self)->addr, 20);
			((u32 *)p)[5] = k; ((u32 *)p)[6] = n;
			for (u32 i = 0; i < k; i++) store(p + 32 + 32 * i, &sp[k - 1 - i]);
			if (n) memcpy(p + 32 + 32 * k, mem + (u32)off->w[0], n);
			logPos += need;
			logCount++;
			NEXT;
		}
		case 0xf0: case 0xf5: { // CREATE, CREATE2
			if (f->isStatic) FAIL(E_STATIC);
			u32 k = op == 0xf5;
			sp -= 3 + k;
			u256 *val = &sp[2 + k], *off = &sp[1 + k], *len = &sp[k];
			EXPAND(off, len);
			u32 n = (u32)len->w[0];
			if (n > 49152) FAIL(E_GAS);
			USE(32000 + (k ? 8 : 2) * WORDS(n));
			const u8 *init = mem + (n ? (u32)off->w[0] : 0);
			i64 g = gas - gas / 64;
			rdLen = 0;
			u256 v = *val;
			Acct *me = A(f->self);
			if (d + 1 >= MAX_FRAMES || lt(&me->bal, &v) || me->nonce == ~0ull) { failValid = 0; *sp++ = U(0); NEXT; }
			u8 addr[32];
			if (k) {
				u8 b[85];
				b[0] = 0xff;
				memcpy(b + 1, me->addr, 20);
				store(b + 21, &sp[0]);
				host_keccak(init, n, b + 53);
				host_keccak(b, 85, addr);
				memmove(addr, addr + 12, 20);
			} else createAddr(me->addr, me->nonce, addr);
			setNonce(f->self, me->nonce + 1);
			u32 x = acctOf(addr);
			warmA(x);
			gas -= g;
			if (A(x)->nonce || A(x)->code) { failValid = 0; *sp++ = U(0); NEXT; }
			SAVE();
			Frame *c = &frames[d + 1];
			if (!stageInit(c, init, n)) FAIL(E_GAS);
			memcpy(c->caller, A(f->self)->addr, 20);
			c->self = c->codeAcct = x; c->isInit = 1; c->isStatic = 0; c->value = v;
			c->input = 0; c->inputLen = 0; c->outOff = c->outLen = 0;
			c->jmark = undo.n;
			note(J_CREATED, x)->aux = A(x)->created;
			A(x)->created = epoch;
			setNonce(x, 1);
			transfer(f->self, x, &v);
			c->gas = g;
			goto enter;
		}
		case 0xf1: case 0xf2: case 0xf4: case 0xfa: { // CALL, CALLCODE, DELEGATECALL, STATICCALL
			u32 hasVal = op <= 0xf2;
			sp -= 6 + hasVal;
			u256 *t = &sp[5 + hasVal]; // gas
			u256 v = hasVal ? sp[4] : U(0);
			u8 addr[20];
			addrOf(addr, &t[-1]);
			u256 *inO = &sp[3], *inL = &sp[2], *outO = &sp[1], *outL = &sp[0];
			int pays = !isz(&v);
			if (op == 0xf1 && pays && f->isStatic) FAIL(E_STATIC);
			EXPAND(inO, inL);
			EXPAND(outO, outL);
			u32 x = acctOf(addr);
			USE(warmA(x) ? 100 : 2600);
			if (pays) USE(9000 + (op == 0xf1 && emptyA(x) ? 25000 : 0));
			i64 g = gas - gas / 64;
			if (fits64(t) && t->w[0] < (u64)g) g = (i64)t->w[0];
			gas -= g;
			if (pays) g += 2300;
			const u8 *in = mem + (isz(inL) ? 0 : (u32)inO->w[0]);
			u32 inLen = (u32)inL->w[0], oo = isz(outL) ? 0 : (u32)outO->w[0], ol = (u32)outL->w[0];
			rdLen = 0;
			if (d + 1 >= MAX_FRAMES || (pays && lt(&A(f->self)->bal, &v))) { gas += g; failValid = 0; *sp++ = U(0); NEXT; }
			u32 self = op == 0xf2 || op == 0xf4 ? f->self : x;
			u32 pid = precompileId(addr);
			if (pid || (!A(x)->code)) {
				u32 m = undo.n;
				if (op == 0xf1) transfer(f->self, x, &v);
				i64 used = 0;
				failValid = 0;
				if (pid == 4) {
					used = 15 + 3 * WORDS(inLen);
					if (used > g) used = -1;
					else if (inLen > RD_CAP) { engineErr = ENG_RDATA; FAIL(E_GAS); }
					else { memcpy(rd, in, inLen); rdLen = inLen; }
				} else if (pid) used = host_precompile(pid, in, inLen, g, rd, &rdLen);
				if (used == -2) { engineErr = ENG_PRECOMPILE; FAIL(E_PRECOMPILE); }
				if (used < 0) { rdLen = 0; rollback(m); *sp++ = U(0); NEXT; }
				gas += g - used;
				memcpy(mem + oo, rd, ol < rdLen ? ol : rdLen);
				*sp++ = U(1);
				NEXT;
			}
			SAVE();
			Frame *c = &frames[d + 1];
			useCode(c, x);
			c->self = self; c->codeAcct = x; c->isInit = 0;
			c->isStatic = f->isStatic || op == 0xfa;
			if (op == 0xf4) { memcpy(c->caller, f->caller, 20); c->value = f->value; }
			else { memcpy(c->caller, A(f->self)->addr, 20); c->value = v; }
			c->input = in; c->inputLen = inLen; c->outOff = oo; c->outLen = ol;
			c->jmark = undo.n;
			if (op == 0xf1) transfer(f->self, x, &v);
			c->gas = g;
			goto enter;
		}
		case 0xf3: case 0xfd: {
			sp -= 2;
			EXPAND(&sp[1], &sp[0]);
			u32 n = (u32)sp[0].w[0];
			const u8 *p = mem + (n ? (u32)sp[1].w[0] : 0);
			if (n > RD_CAP) { engineErr = ENG_RDATA; FAIL(E_GAS); }
			if (op == 0xfd) {
				// An unchanged re-throw of the child's data keeps the child as the origin.
				if (failValid && failDepth == (u32)d + 1 && n == rdLen && eq(p, rd, n)) failDepth = d;
				else failOrigin = failDepth = d, failErr = REVERT, saveTrail(f->serial);
				failValid = 1;
				pc--;
				SAVE();
				site(d);
				memcpy(rd, p, n);
				rdLen = n;
				err = REVERT;
				goto undoFrame;
			}
			memcpy(rd, p, n);
			rdLen = n;
			goto done;
		}
		case 0xff: {
			if (f->isStatic) FAIL(E_STATIC);
			u8 a[20];
			addrOf(a, --sp);
			u32 x = acctOf(a);
			USE(5000 + (warmA(x) ? 0 : 2600));
			u256 b = A(f->self)->bal;
			if (!isz(&b) && emptyA(x)) USE(25000);
			int fresh = A(f->self)->created == epoch;
			if (x != f->self) transfer(f->self, x, &b);
			else if (fresh) setBal(x, U(0));
			if (fresh && A(f->self)->doomed != epoch) {
				note(J_DOOM, f->self)->aux = A(f->self)->doomed;
				A(f->self)->doomed = epoch;
			}
			rdLen = 0;
			goto done;
		}
		default: FAIL(E_OP);
		}

	done:
		if (f->isInit) {
			if (rdLen > 24576 || (rdLen && rd[0] == 0xef)) FAIL(E_CODE);
			i64 dep = 200ll * rdLen;
			if (gas < dep) FAIL(E_GAS);
			gas -= dep;
			setCodeIx(f->self, addCode(rd, rdLen));
			if (d) rdLen = 0; // the outermost creation reports the deployed code as its output
		}
		failValid = 0;
		tmpPos = f->tmpmark;
		if (!d) { f->gas = gas; return OK; }
		{
			Frame *c = f;
			i64 left = gas;
			d--;
			LOADF();
			gas += left;
			memcpy(mem + c->outOff, rd, c->outLen < rdLen ? c->outLen : rdLen);
			if (c->isInit) loadN(sp++, A(c->self)->addr, 20);
			else *sp++ = U(1);
		}
		continue;

	fail:
		pc--; // decode advanced it; report the failing instruction
		SAVE();
		site(d);
		failValid = 1; failOrigin = failDepth = d; failErr = err; saveTrail(f->serial);
		rdLen = 0;
		gas = 0;
		if (engineErr) return err;
	undoFrame:
		rollback(f->jmark);
		logPos = f->logmark; logCount = f->logcmark; refund = f->refundmark; tmpPos = f->tmpmark;
		if (!d) { f->gas = gas; return err; }
		{
			Frame *c = f;
			i64 left = gas;
			d--;
			LOADF();
			gas += left;
			memcpy(mem + c->outOff, rd, c->outLen < rdLen ? c->outLen : rdLen);
			*sp++ = U(0);
		}
		continue;

	enter:
		{
			Frame *p = f;
			Frame *c = &frames[++d];
			c->pc = 0;
			c->base = c->sp = p->sp;
			c->mem = p->mem + p->msize;
			c->msize = 0;
			c->serial = ++frameSerial;
			c->logmark = logPos; c->logcmark = logCount; c->refundmark = refund;
			LOADF();
		}
	}
}

// ---------------------------------------------------------------- transactions
// Returns 1 when the transaction was executed (possibly failing), 0 when it is invalid:
// env.err then holds 1 = intrinsic gas, 2 = balance, 3 = init code size.
EXPORT(transact) u32 transact(void) {
	epoch++;
	engineErr = 0; rdLen = 0; logPos = 0; logCount = 0; tmpPos = 0; refund = 0; failValid = 0; trailPos = 0; frameSerial = 0; trailN = 0;
	env.engineErr = 0; env.err = 0; env.chainLen = 0;
	u32 n = env.dataLen, nz = 0;
	for (u32 i = 0; i < n; i++) nz += io[i] != 0;
	u64 tokens = n + 3ull * nz;
	i64 intrinsic = 21000 + 4 * tokens + (env.isCreate ? 32000 + 2 * WORDS(n) : 0);
	i64 floor = env.prague ? 21000 + 10 * tokens : 0;
	if (env.isCreate && n > 49152) { env.err = 3; return 0; }
	if (env.gas < intrinsic || env.gas < floor) { env.err = 1; return 0; }
	u32 from = acctOf(env.origin), cb = acctOf(env.coinbase);
	u256 g = U((u64)env.gas), fee = mul(&g, &env.gasPrice), need = add(&fee, &env.value);
	if (lt(&A(from)->bal, env.noFee ? &env.value : &need)) { env.err = 2; return 0; }
	if (!env.noFee) setBal(from, sub(&A(from)->bal, &fee));
	u64 nonce = A(from)->nonce;
	setNonce(from, nonce + 1);
	warmA(from); warmA(cb);
	u8 pa[20] = {0};
	for (u32 i = 1; i <= (env.prague ? 0x11 : 0x0a); i++) { pa[19] = i; warmA(acctOf(pa)); }

	u8 addr[20];
	if (env.isCreate) createAddr(env.origin, nonce, addr); else memcpy(addr, env.to, 20);
	memcpy(env.created, addr, 20);
	u32 x = acctOf(addr);
	warmA(x);
	Frame *f = &frames[0];
	memset(f, 0, sizeof *f);
	i64 left = env.gas - intrinsic;
	u32 err = OK;
	f->jmark = undo.n;
	f->self = f->codeAcct = x;
	f->isInit = env.isCreate;
	memcpy(f->caller, env.origin, 20);
	f->value = env.value;
	f->base = f->sp = stacks;
	f->mem = evmmem;
	f->gas = left;
	u32 pid = env.isCreate ? 0 : precompileId(addr);
	if (env.isCreate) {
		if (A(x)->nonce || A(x)->code) err = E_COLLIDE, left = 0;
		else {
			note(J_CREATED, x)->aux = A(x)->created;
			A(x)->created = epoch;
			setNonce(x, 1);
			stageInit(f, io, n);
		}
	} else { f->input = io; f->inputLen = n; useCode(f, x); }
	if (!err) {
		transfer(from, x, &env.value);
		if (pid) {
			i64 used;
			if (pid == 4) { used = 15 + 3 * WORDS(n); memcpy(rd, io, n); rdLen = n; if (used > left) used = -1; }
			else used = host_precompile(pid, io, n, left, rd, &rdLen);
			if (used == -2) engineErr = ENG_PRECOMPILE;
			if (used < 0) { err = E_PRECOMPILE; left = 0; rdLen = 0; rollback(f->jmark); }
			else left -= used;
		} else if (env.isCreate || f->codeLen) { err = run(); left = f->gas; }
	}
	if (err) refund = 0;
	i64 used = env.gas - left;
	i64 back = refund < used / 5 ? refund : used / 5;
	used -= back;
	if (used < floor) used = floor;
	if (!env.noFee) {
		u256 r = U((u64)(env.gas - used)), rf = mul(&r, &env.gasPrice);
		setBal(from, add(&A(from)->bal, &rf));
		u256 tip = lt(&env.gasPrice, &env.baseFee) ? U(0) : sub(&env.gasPrice, &env.baseFee);
		u256 us = U((u64)used), pay = mul(&us, &tip);
		if (!isz(&pay)) setBal(cb, add(&A(cb)->bal, &pay));
	}
	// EIP-6780: only contracts created in this transaction are really removed.
	for (u32 i = f->jmark, end = undo.n; i < end; i++) {
		Undo *j = vat(&undo, sizeof(Undo), i);
		if (j->type != J_DOOM) continue;
		u32 a = j->ref;
		setBal(a, U(0)); setNonce(a, 0); setCodeIx(a, 0);
		note(J_INCARN, a)->aux = A(a)->incarn;
		A(a)->incarn = epoch; // never reused
	}
	env.status = err == OK; env.err = err; env.engineErr = engineErr;
	env.rdPtr = (u32)rd; env.rdLen = rdLen;
	env.logPtr = (u32)logbuf; env.logBytes = logPos; env.logCount = logCount;
	env.gasUsed = used; env.refund = back;
	env.chainPtr = (u32)chain; env.chainLen = err && failValid ? failOrigin + 1 : 0;
	env.failErr = failErr; env.trailPtr = (u32)trailOut; env.trailLen = trailN;
	return 1;
}

// ---------------------------------------------------------------- host access
EXPORT(io) u8 *ioPtr(void) { return io; }
EXPORT(ioCap) u32 ioCap(void) { return IO_CAP; }
EXPORT(env) Env *envPtr(void) { return &env; }
// Env offsets for the host, so it never duplicates the struct layout.
EXPORT(layout) u32 layout(u32 i) {
	switch (i) {
	case 0: return sizeof(Env);
	case 1: return __builtin_offsetof(Env, coinbase);
	case 2: return __builtin_offsetof(Env, isCreate);
	case 3: return __builtin_offsetof(Env, gas);
	case 4: return __builtin_offsetof(Env, status);
	case 5: return __builtin_offsetof(Env, gasUsed);
	case 6: return __builtin_offsetof(Env, created);
	case 7: return __builtin_offsetof(Env, failErr);
	case 8: return sizeof(Site);
	}
	return 0;
}
// io[0..20) = address. Writes balance(32) nonce(8, LE) codePtr(4) codeLen(4) codeHash(32) at io+32.
EXPORT(getAccount) void getAccount(void) {
	u32 a = acctOf(io);
	store(io + 32, &A(a)->bal);
	*(u64 *)(io + 64) = A(a)->nonce;
	u32 c = A(a)->code;
	*(u32 *)(io + 72) = c ? C(c)->code : 0;
	*(u32 *)(io + 76) = c ? C(c)->len : 0;
	memcpy(io + 80, codeHash(a), 32);
}
EXPORT(setBalance) void setBalance(void) { u256 v; load(&v, io + 32); setBal(acctOf(io), v); }
EXPORT(setNonce) void setNonceX(u64 n) { setNonce(acctOf(io), n); }
EXPORT(setCode) void setCode(u32 len) { u32 a = acctOf(io); setCodeIx(a, addCode(io + 32, len)); }
EXPORT(getStorage) void getStorage(void) { u256 k; load(&k, io + 32); store(io + 64, &S(slotOf(acctOf(io), &k))->val); }
EXPORT(setStorage) void setStorage(void) { u256 k, v; load(&k, io + 32); load(&v, io + 64); setVal(slotOf(acctOf(io), &k), &v); }
// A checkpoint is six counters; restoring costs only the writes made since.
EXPORT(checkpoint) void checkpoint(void) {
	u32 *o = (u32 *)io;
	o[0] = undo.n; o[1] = slots.n; o[2] = accts.n; o[3] = codes.n; o[4] = codeSegI; o[5] = codeSegPos;
}
EXPORT(restore) void restore(void) {
	u32 o[6];
	memcpy(o, io, 24);
	rollback(o[0]);
	while (slots.n > o[1]) { Slot *s = S(--slots.n); slotIx[hSlot(s->acct, &s->key) & (slotCap - 1)] = s->next; }
	while (accts.n > o[2]) { Acct *a = A(--accts.n); acctIx[hAddr(a->addr) & (acctCap - 1)] = a->next; }
	codes.n = o[3]; codeSegI = o[4]; codeSegPos = o[5];
	epoch++;
}
// Drop undo history. Only valid while the host holds no checkpoint.
EXPORT(forget) void forget(void) { undo.n = 0; }
EXPORT(heapUsed) u32 heapUsed(void) { return heapPos ? heapPos - (u32)&__heap_base : 0; }
