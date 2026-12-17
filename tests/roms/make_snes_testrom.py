#!/usr/bin/env python3
"""Write a tiny Super Nintendo test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame from a frame counter and from the buttons held on controller 1,
and plays a square tone whose pitch follows the same two values. That is
enough for a frontend test to tell whether picture, sound and input reach
the core and whether two runs with the same input give the same frames.

It is a 32 KiB LoROM cartridge image with the standard header, assembled by
the few lines below, so the tests need no game of anyone else's. The main
processor (a 65816) takes no interrupt: it waits for each vertical blank by
reading a status register, and reads the timer's flag the same way to find
the end of the picture, where it writes a window register that changes
nothing on the screen (the frame loop says why). The tone comes from the
sound processor (an SPC700) and the sound chip beside it: at start the main
processor sends it a short program of ours, with a sample of one square
wave, through the four ports between the two processors, the way the sound
processor's boot program takes bytes; after that it sends two bytes a frame,
from which that program sets the pitch.

usage: make_snes_testrom.py <output.sfc>

SPDX-License-Identifier: MIT
"""
import sys

ROM_SIZE = 0x8000   # one bank of LoROM: the cartridge appears at $8000-$FFFF of bank 0
ORIGIN = 0x8000     # where the first byte of the image appears to the processor

# The addresses the main program reads and writes, by name, written the way
# the assembler reads them: two hex digits for the direct page, four for the
# data bank. The hardware's own names are in the comments.
NAMES = {
    'FRAMES': '$00',            # the frame counter, a word in work RAM
    'BUTTONS': '$02',           # the buttons held, a word: B Y Select Start Up Down Left Right A X L R 0 0 0 0
    'SHIFTED': '$04',           # the buttons a place lower, a word: one colour bit each
    'SCREEN': '$2100',          # INIDISP: picture off (forced blank) and brightness
    'SPRITE_ADDRESS': '$2102',  # OAMADDL/H: where sprite memory is written
    'SPRITE_DATA': '$2104',     # OAMDATA
    'BG_MODE': '$2105',         # BGMODE: how many backgrounds, of how many colours
    'BG1_MAP': '$2107',         # BG1SC: where background 1 takes its map from, and its size
    'BG12_TILES': '$210B',      # BG12NBA: where backgrounds 1 and 2 take their tiles from
    'VIDEO_STEP': '$2115',      # VMAIN: when the video address moves on, and by how much
    'VIDEO_ADDRESS': '$2116',   # VMADDL/H: a word address in video memory
    'VIDEO_DATA': '$2118',      # VMDATAL/H: a word to write there
    'COLOUR_ADDRESS': '$2121',  # CGADD: which colour is written next
    'COLOUR_DATA': '$2122',     # CGDATA: the colour, low byte then high byte
    'WINDOW_LEFT': '$2126',     # WH0: where window 1 starts; no layer uses the windows
    'MAIN_SCREEN': '$212C',     # TM: the layers drawn
    'FIXED_COLOUR': '$2132',    # COLDATA: the colour added or taken away by colour math
    'SOUND_PORT0': '$2140',     # APUIO0 to APUIO3: the four ports to the sound processor
    'SOUND_PORT1': '$2141',
    'SOUND_PORT2': '$2142',
    'WRAM_ADDRESS': '$2181',    # WMADDL/M: an address in work RAM, for the port below
    'WRAM_BANK': '$2183',       # WMADDH: its seventeenth bit
    'CPU_CONTROL': '$4200',     # NMITIMEN: the interrupts, and the automatic read of the pads
    'IO_PORT': '$4201',         # WRIO
    'TIMER_DOT': '$4207',       # HTIMEL/H: the dot of a line the timer waits for
    'TIMER_LINE': '$4209',      # VTIMEL/H: the line
    'DMA_START': '$420B',       # MDMAEN: the DMA channels to run now
    'HDMA_START': '$420C',      # HDMAEN: the DMA channels to run on each line
    'ROM_SPEED': '$420D',       # MEMSEL: slow or fast cartridge reads
    'BLANK_STARTED': '$4210',   # RDNMI: bit 7 is set when the vertical blank starts, and cleared by the read
    'TIMER_REACHED': '$4211',   # TIMEUP: bit 7 is set when the timer's line and dot come, and cleared by the read
    'PAD_READING': '$4212',     # HVBJOY: bit 0 is set while the pads are being read
    'PAD1': '$4218',            # JOY1L/H: what the automatic read found on controller 1
    'DMA_MODE': '$4300',        # DMAP0: channel 0's direction, steps and pattern of ports
    'DMA_PORT': '$4301',        # BBAD0: the port it writes, as $21xx
    'DMA_SOURCE': '$4302',      # A1T0L/H: the address it reads
    'DMA_SOURCE_BANK': '$4304', # A1B0
    'DMA_COUNT': '$4305',       # DAS0L/H: the bytes to copy; zero means 65536
}

# The video memory layout, in words.
TILES = 0x0000      # background 1's tiles; tile 1 is the checkerboard
MAP = 0x0400        # background 1's map: 32 by 32 cells

DMA_RUN = 0x1000    # the bytes one DMA run clears: about a tenth of a frame

# Where the timer marks each frame: the last line of the picture, at a dot
# past the one at which Snes9x draws a line (128). The frame loop says why.
LAST_LINE = 224
LATE_DOT = 200

# The sound processor's program and data, at $0200 of its memory.
SOUND_ORIGIN = 0x0200
SOUND_DIRECTORY = 0x0300    # where the sound chip finds the start of each sample
SOUND_ECHO = 0x0400         # the four bytes the sound chip reads as its echo
SOUND_BASE_PITCH = 0x0400   # the pitch for a value of 0: 500 Hz for a wave of 16 samples

# The sound chip's registers (the DSP's), written after all are set to zero:
# the last two turn the sound on and start voice 0. The chip plays a sample
# at 32000 samples a second times pitch / $1000.
SOUND_REGISTERS = [
    (0x5D, SOUND_DIRECTORY >> 8),  # DIR: the sample directory
    (0x6D, SOUND_ECHO >> 8),       # ESA: the echo buffer (its writes stay off)
    (0x00, 0x40),                  # VOL(L) of voice 0
    (0x01, 0x40),                  # VOL(R)
    (0x02, 0x00),                  # P(L): the pitch, low byte
    (0x03, 0x08),                  # P(H): high byte, $0800 to begin with
    (0x04, 0x00),                  # SRCN: sample 0
    (0x05, 0x00),                  # ADSR(1): bit 7 clear, so GAIN sets the volume envelope
    (0x07, 0x7F),                  # GAIN: a fixed level, near the top
    (0x0C, 0x40),                  # MVOL(L): the main volume
    (0x1C, 0x40),                  # MVOL(R)
    (0x6C, 0x20),                  # FLG: no reset, not muted, echo writes off
    (0x4C, 0x01),                  # KON: start voice 0
]

# One block of the sound chip's sample format (BRR): a header byte, then 16
# samples of four bits each, high nibble first. The header says shift by 11,
# no filter, and loop: the block ends the sample and starts it again. Eight
# samples of +7 and eight of -7 make one period of a square wave.
SQUARE_WAVE = bytes([0xB3, 0x77, 0x77, 0x77, 0x77, 0x99, 0x99, 0x99, 0x99])


class Assembler:
    """Just enough 65816 for this file, one instruction a line written the
    usual way: '#' for a number, two hex digits for a direct page address and
    four for an address in the data bank, ',x' to add X, 'a' for the
    accumulator, and a label wherever an address or a number goes. It follows
    REP and SEP to know whether a number takes one byte or two, and checks
    that every branch lands where the register sizes are the ones it leaves."""

    # The opcode for each mnemonic and kind of operand.
    OPCODES = {
        'lda': {'#': 0xA9, 'dp': 0xA5, 'abs': 0xAD, 'abs,x': 0xBD},
        'ldx': {'#': 0xA2},
        'ldy': {'#': 0xA0},
        'sta': {'dp': 0x85, 'abs': 0x8D},
        'stx': {'abs': 0x8E},
        'stz': {'abs': 0x9C, 'abs,x': 0x9E},
        'and': {'#': 0x29},
        'eor': {'#': 0x49, 'dp': 0x45},
        'cmp': {'abs': 0xCD},
        'cpx': {'#': 0xE0, 'abs': 0xEC},
        'inc': {'a': 0x1A, 'dp': 0xE6},
        'lsr': {'a': 0x4A},
        'rep': {'#': 0xC2},
        'sep': {'#': 0xE2},
    }
    IMPLIED = {
        'sei': 0x78, 'clc': 0x18, 'xce': 0xFB, 'txs': 0x9A, 'tcd': 0x5B,
        'txa': 0x8A, 'xba': 0xEB, 'pha': 0x48, 'plb': 0xAB, 'inx': 0xE8,
        'dex': 0xCA, 'dey': 0x88, 'rti': 0x40,
    }
    BRANCHES = {'bpl': 0x10, 'bcs': 0xB0, 'bne': 0xD0, 'bra': 0x80}
    # Which register's size a number takes: the accumulator's or X's and Y's.
    INDEX_SIZED = {'ldx', 'ldy', 'cpx'}

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []        # (offset, label, kind, sizes where it is used)
        self.wide_a = False     # after XCE the registers are 8 bits wide
        self.wide_x = False

    def here(self):
        return ORIGIN + len(self.code)

    def sizes(self):
        return (self.wide_a, self.wide_x)

    def label(self, name):
        assert name not in self.labels, name
        self.labels[name] = (self.here(), self.sizes())

    def emit(self, *values):
        self.code.extend(values)

    def word(self, text):
        """Two bytes: a number written '$1234', or a label's address."""
        if text.startswith('$'):
            value = int(text[1:], 16)
        else:
            self.fixups.append((len(self.code), text, 'word', self.sizes()))
            value = 0
        self.emit(value & 0xFF, value >> 8)

    def __call__(self, line):
        """Assembles one instruction, such as 'sta COLOUR_DATA' or 'lda sound,x'."""
        mnemonic, _, operand = line.partition(' ')
        operand = operand.strip()
        if mnemonic in self.IMPLIED:
            assert not operand, line
            self.emit(self.IMPLIED[mnemonic])
            return
        if mnemonic in self.BRANCHES:
            self.emit(self.BRANCHES[mnemonic])
            self.fixups.append((len(self.code), operand, 'branch', self.sizes()))
            self.emit(0)
            return
        immediate = operand.startswith('#')
        text = operand[1:] if immediate else operand
        indexed = text.endswith(',x')
        if indexed:
            text = text[:-2]
        text = NAMES.get(text, text)
        if immediate:
            mode = '#'
        elif text == 'a':
            mode = 'a'
        elif text.startswith('$') and len(text) == 3:
            mode = 'dp'
        else:
            mode = 'abs'  # four hex digits or a label: an address in the data bank
        if indexed:
            mode += ',x'
        self.emit(self.OPCODES[mnemonic][mode])
        if mode in ('dp', 'dp,x'):
            self.emit(int(text[1:], 16))
        elif mode in ('abs', 'abs,x'):
            self.word(text)
        elif mode == '#':
            if mnemonic in ('rep', 'sep'):
                bits = int(text[1:], 16)
                self.emit(bits)
                wide = mnemonic == 'rep'
                if bits & 0x20:
                    self.wide_a = wide
                if bits & 0x10:
                    self.wide_x = wide
            elif (self.wide_x if mnemonic in self.INDEX_SIZED else self.wide_a):
                self.word(text)
            else:
                assert text.startswith('$') and int(text[1:], 16) < 0x100, line
                self.emit(int(text[1:], 16))

    def link(self):
        for offset, name, kind, sizes in self.fixups:
            target, expected = self.labels[name]
            if kind == 'branch':
                # A branch counts from the end of its instruction, and lands
                # where the register sizes are the ones it leaves.
                assert sizes == expected, f'{name}: the register sizes differ'
                distance = target - (ORIGIN + offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
            else:
                self.code[offset] = target & 0xFF
                self.code[offset + 1] = target >> 8
        return bytes(self.code)


class SoundAssembler:
    """Just enough SPC700 for the sound processor's program, one instruction a
    line written the usual way: '#' for a number, '$' and two hex digits for
    a direct page address, '!' before a full address, the registers by name,
    and a label for a branch. The destination comes first."""

    # The opcode for each mnemonic and pair of operand kinds.
    OPCODES = {
        ('mov', 'a', '#'): 0xE8,
        ('mov', 'x', '#'): 0xCD,
        ('mov', 'dp', '#'): 0x8F,
        ('mov', 'dp', 'a'): 0xC4,
        ('mov', 'dp', 'x'): 0xD8,
        ('mov', 'a', 'dp'): 0xE4,
        ('mov', 'dp', 'dp'): 0xFA,
        ('mov', 'abs', 'a'): 0xC5,
        ('cmp', 'x', '#'): 0xC8,
        ('and', 'a', '#'): 0x28,
        ('adc', 'a', '#'): 0x88,
        ('dec', 'x'): 0x1D,
        ('clrc',): 0x60,
        ('clrp',): 0x20,
    }
    BRANCHES = {'bra': 0x2F, 'beq': 0xF0, 'bpl': 0x10}

    def __init__(self, origin):
        self.origin = origin
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label)

    def here(self):
        return self.origin + len(self.code)

    def label(self, name):
        self.labels[name] = self.here()

    @staticmethod
    def kind(operand):
        if operand in ('a', 'x'):
            return operand, []
        if operand.startswith('#$'):
            return '#', [int(operand[2:], 16)]
        if operand.startswith('!$'):
            address = int(operand[2:], 16)
            return 'abs', [address & 0xFF, address >> 8]
        assert operand.startswith('$') and len(operand) == 3, operand
        return 'dp', [int(operand[1:], 16)]

    def __call__(self, line):
        mnemonic, _, rest = line.partition(' ')
        if mnemonic in self.BRANCHES:
            self.code += bytes([self.BRANCHES[mnemonic], 0])
            self.fixups.append((len(self.code) - 1, rest.strip()))
            return
        operands = [self.kind(arg.strip()) for arg in rest.split(',')] if rest.strip() else []
        opcode = self.OPCODES[(mnemonic, *(kind for kind, _ in operands))]
        extra = [byte for _, data in operands for byte in data]
        if len(operands) == 2 and operands[0][0] == 'dp' and operands[1][0] in ('#', 'dp'):
            extra.reverse()  # MOV dp,#n and MOV dp,dp are written source first
        self.code += bytes([opcode, *extra])

    def link(self):
        for offset, name in self.fixups:
            distance = self.labels[name] - (self.origin + offset + 1)
            assert -128 <= distance <= 127, name
            self.code[offset] = distance & 0xFF
        return bytes(self.code)


def sound_program():
    """The sound processor's program, its sample directory and its sample, as
    one block of its memory from SOUND_ORIGIN on."""
    s = SoundAssembler(SOUND_ORIGIN)

    # The direct page is page 0, where $F2 to $F7 are the sound chip's
    # address and data and the four ports.
    s('clrp')

    # The four bytes the sound chip reads as its echo, to zero. Its echo is
    # never heard (no voice feeds it and its volume is zero) and never
    # written (FLG keeps echo writes off), but what it reads is part of its state.
    s('mov a,#$00')
    for offset in range(4):
        s(f'mov !${SOUND_ECHO + offset:04X},a')

    # Every register of the sound chip to zero, apart from FLG, which first
    # holds every voice off and the sound muted. $F2 says which register
    # $F3 reads and writes.
    s('mov $F2,#$6C')
    s('mov $F3,#$E0')
    s('mov x,#$7F')
    s.label('clear')
    s('cmp x,#$6C')
    s('beq next')
    s('mov $F2,x')
    s('mov $F3,#$00')
    s.label('next')
    s('dec x')
    s('bpl clear')

    for register, value in SOUND_REGISTERS:
        s(f'mov $F2,#${register:02X}')
        s(f'mov $F3,#${value:02X}')

    # For ever: the value the main processor writes to ports 0 and 1 ($F4
    # and $F5 here), low byte first, sets the pitch: SOUND_BASE_PITCH plus
    # its low twelve bits, 500 to 2500 Hz.
    assert SOUND_BASE_PITCH & 0xFF == 0
    s.label('loop')
    s('mov a,$F5')
    s('and a,#$0F')
    s('clrc')
    s(f'adc a,#${SOUND_BASE_PITCH >> 8:02X}')
    s('mov $F2,#$03')
    s('mov $F3,a')                        # the high byte of the pitch
    s('mov $F2,#$02')
    s('mov $F3,$F4')                      # and the low byte, as it came
    s('bra loop')

    code = s.link()
    block = bytearray(SOUND_DIRECTORY + 4 + len(SQUARE_WAVE) - SOUND_ORIGIN)
    assert len(code) <= SOUND_DIRECTORY - SOUND_ORIGIN
    block[:len(code)] = code
    # Directory entry 0: where sample 0 starts, and where it starts again
    # when it loops. Both are its one block, right after the directory.
    sample = SOUND_DIRECTORY + 4
    at = SOUND_DIRECTORY - SOUND_ORIGIN
    block[at:at + 4] = bytes([sample & 0xFF, sample >> 8] * 2)
    block[at + 4:] = SQUARE_WAVE
    return bytes(block)


def program():
    sound = sound_program()
    a = Assembler()

    a.label('reset')
    a('sei')
    a('clc')
    a('xce')                    # from the 6502's mode the processor starts in to its own
    a('rep #$38')               # A, X and Y of 16 bits; binary arithmetic
    a('ldx #$1FFF')
    a('txs')                    # the stack at the top of the first 8 KiB of work RAM
    a('lda #$0000')
    a('tcd')                    # the direct page at $0000
    a('sep #$20')               # A of 8 bits from here on, but where it says otherwise
    a('pha')
    a('plb')                    # the data bank is bank 0
    a('lda #$8F')
    a('sta SCREEN')             # picture off while the video chip is set up
    a('stz CPU_CONTROL')        # no interrupts, no automatic pad read yet
    a('stz HDMA_START')
    a('stz ROM_SPEED')          # slow cartridge reads, as the header says
    a('lda #$FF')
    a('sta IO_PORT')            # all its lines high, as at power-on

    # Every register of the video chip from $2101 to $2133 to zero, twice
    # each: the scroll registers take two writes. The data ports among them
    # write zeros into memories that are all set below.
    a('ldx #$2101')
    a.label('clear_registers')
    a('stz $0000,x')
    a('stz $0000,x')
    a('inx')
    a('cpx #$2134')
    a('bne clear_registers')
    a('lda #$E0')
    a('sta FIXED_COLOUR')       # black, in all three channels

    # DMA channel 0 copies a zero byte of the cartridge over and over: to all
    # 128 KiB of work RAM, to all 64 KiB of video memory, to all 256 colours,
    # each address moving on from one run to the next. A run halts the
    # processor until it is done, and an emulator may end a frontend's frame
    # only between two instructions (Snes9x does): a run longer than a frame
    # would put two frames' sound in one, so the runs are of 4 KiB.
    a('ldx #$0000')
    a('stx WRAM_ADDRESS')
    a('stz WRAM_BANK')
    for name, port, mode, size in (('wram', 0x80, 0x08, 0x20000), ('vram', 0x18, 0x09, 0x10000), ('cgram', 0x22, 0x08, 0x200)):
        if name == 'vram':
            a('lda #$80')
            a('sta VIDEO_STEP')         # the address moves on by a word after its high byte
            a('ldx #$0000')
            a('stx VIDEO_ADDRESS')
        if name == 'cgram':
            a('stz COLOUR_ADDRESS')
        # The mode: from the cartridge to the video chip, the source address
        # fixed, and one port (8) or two in turn (9).
        a(f'lda #${mode:02X}')
        a('sta DMA_MODE')
        a(f'lda #${port:02X}')
        a('sta DMA_PORT')
        a('ldx #zero')
        a('stx DMA_SOURCE')
        a('stz DMA_SOURCE_BANK')
        a('lda #$01')
        run = min(size, DMA_RUN)
        a(f'ldy #${size // run:04X}')
        a.label(f'clear_{name}')
        a(f'ldx #${run:04X}')
        a('stx DMA_COUNT')
        a('sta DMA_START')
        a('dey')
        a(f'bne clear_{name}')

    # Sprites: all 128 at line 240, below the picture, so that no line of it
    # holds one; small; and the second table, which holds the ninth bit of
    # X and the size, to zero.
    a('ldx #$0000')
    a('stx SPRITE_ADDRESS')
    a('ldx #$0080')
    a.label('sprites')
    a('stz SPRITE_DATA')        # X
    a('lda #$F0')
    a('sta SPRITE_DATA')        # Y
    a('stz SPRITE_DATA')        # tile
    a('stz SPRITE_DATA')        # palette, priority, flips
    a('dex')
    a('bne sprites')
    a('ldx #$0020')
    a.label('sprite_bits')
    a('stz SPRITE_DATA')
    a('dex')
    a('bne sprite_bits')

    # Tile 1: two bit planes a row, plane 0 in the low byte, the leftmost
    # pixel in bit 7. The upper rows are four pixels of colour 1 and four of
    # colour 2, the lower rows the other way round: tile after tile, a
    # checkerboard of 4-pixel squares.
    a(f'ldx #${TILES + 8:04X}')
    a('stx VIDEO_ADDRESS')
    a('rep #$20')
    for row in range(8):
        a(f'lda #${0x0FF0 if row < 4 else 0xF00F:04X}')
        a('sta VIDEO_DATA')

    # The map: tile 1, palette 0, in each of its 32 by 32 cells.
    a(f'ldx #${MAP:04X}')
    a('stx VIDEO_ADDRESS')
    a('lda #$0001')
    a('ldx #$0400')
    a.label('fill_map')
    a('sta VIDEO_DATA')
    a('dex')
    a('bne fill_map')
    a('sep #$20')

    # Mode 0 (four backgrounds of four colours each), background 1 alone on
    # the screen, not scrolled.
    a('stz BG_MODE')
    a(f'lda #${(MAP >> 10) << 2:02X}')
    a('sta BG1_MAP')            # the map's address in units of 1K words; 32 by 32 cells
    a(f'lda #${TILES >> 12:02X}')
    a('sta BG12_TILES')         # the tiles' address in units of 4K words
    a('lda #$01')
    a('sta MAIN_SCREEN')

    # The sound processor runs its boot program, which says it is ready with
    # $AA in port 0 and $BB in port 1. It takes the address of a block in
    # ports 2 and 3, a nonzero byte in port 1, and $CC in port 0; it answers
    # with $CC. Then each byte comes in port 1 with its count in port 0,
    # from 0, and the byte is taken once port 0 comes back.
    a('ldx #$BBAA')
    a.label('wait_ready')
    a('cpx SOUND_PORT0')        # ports 0 and 1 at once
    a('bne wait_ready')
    a(f'ldx #${SOUND_ORIGIN:04X}')
    a('stx SOUND_PORT2')
    a('lda #$01')
    a('sta SOUND_PORT1')
    a('lda #$CC')
    a('sta SOUND_PORT0')
    a.label('wait_start')
    a('cmp SOUND_PORT0')
    a('bne wait_start')
    a('ldx #$0000')
    a.label('send')
    a('lda sound,x')
    a('sta SOUND_PORT1')
    a('txa')                    # the count, the low byte of X
    a('sta SOUND_PORT0')
    a.label('wait_byte')
    a('cmp SOUND_PORT0')
    a('bne wait_byte')
    a('inx')
    a(f'cpx #${len(sound):04X}')
    a('bne send')
    # The end of the block: the address the program starts at, zero in port
    # 1 (no other block), and a count two past the last one in port 0.
    a(f'ldx #${SOUND_ORIGIN:04X}')
    a('stx SOUND_PORT2')
    a('stz SOUND_PORT1')
    a('inc a')
    a('inc a')
    a('sta SOUND_PORT0')
    a.label('wait_run')
    a('cmp SOUND_PORT0')
    a('bne wait_run')

    # From now on the pads are read at each vertical blank, and the timer
    # marks one line and dot of each frame. It interrupts nothing: the
    # processor ignores interrupts, and reads the timer's flag instead.
    a(f'ldx #${LATE_DOT:04X}')
    a('stx TIMER_DOT')
    a(f'ldx #${LAST_LINE:04X}')
    a('stx TIMER_LINE')
    a('lda #$31')
    a('sta CPU_CONTROL')        # the timer at a line and a dot; the automatic pad read
    # A flag left from the set-up is cleared by reading it; at the next
    # blank the picture goes on.
    a('lda BLANK_STARTED')
    a.label('first_blank')
    a('lda BLANK_STARTED')
    a('bpl first_blank')
    a('lda #$0F')
    a('sta SCREEN')             # picture on, full brightness
    a('bra in_blank')

    # Once per frame.
    a.label('frame')
    a('lda BLANK_STARTED')
    a('bpl frame')
    a.label('in_blank')
    # The automatic read of the pads takes the first lines of the blank.
    a.label('wait_pad')
    a('lda PAD_READING')
    a('lsr a')
    a('bcs wait_pad')
    a('lda #$01')
    a('sta COLOUR_ADDRESS')     # colours 1 and 2 follow
    a('rep #$20')
    a('inc FRAMES')
    a('lda PAD1')
    a('sta BUTTONS')
    a('lsr a')
    a('sta SHIFTED')            # bits 14 to 3: one for each button, as many as a colour has
    # Colour 1: the frame counter, with a bit flipped for each button held.
    # A colour is 0BBBBBGGGGGRRRRR, low byte first: its red changes every frame.
    a('eor FRAMES')
    a('sep #$20')
    a('sta COLOUR_DATA')
    a('xba')
    a('and #$7F')
    a('sta COLOUR_DATA')
    # Colour 2: white, with a bit taken away for each button held.
    a('rep #$20')
    a('lda SHIFTED')
    a('eor #$7FFF')
    a('sep #$20')
    a('sta COLOUR_DATA')
    a('xba')
    a('sta COLOUR_DATA')
    # The sound processor's value, in ports 0 and 1 at once: the frame
    # counter, with a bit flipped for each button held, B in bit 11 to R in bit 0.
    a('rep #$20')
    a('lda BUTTONS')
    for _ in range(4):
        a('lsr a')
    a('eor FRAMES')
    a('sta SOUND_PORT0')
    a('sep #$20')

    # Snes9x keeps a note in its state that it has to work out the windows
    # again before it draws. A frame it draws clears the note and a frame it
    # runs without a picture does not, so with nothing more the two would
    # leave different states. A window register written after Snes9x has
    # drawn the last line of the picture, and before the frame ends, sets
    # the note again either way: the timer marks that place. No layer uses
    # the windows, so the write changes nothing on the screen. A flag left
    # from earlier is cleared first. The value is new each frame, since
    # Snes9x ignores a write that changes nothing.
    a('lda TIMER_REACHED')
    a.label('wait_timer')
    a('lda TIMER_REACHED')
    a('bpl wait_timer')
    a('lda FRAMES')
    a('sta WINDOW_LEFT')
    a('bra frame')

    # Every interrupt, none of which is enabled.
    a.label('ignore')
    a('rti')

    a.label('zero')
    a.emit(0x00)
    a.label('sound')
    a.emit(*sound)
    return a.link(), {name: address for name, (address, _) in a.labels.items()}


def header():
    """The 64 bytes at $FFC0: the cartridge's description, then the
    addresses the processor starts at and goes to on an interrupt."""
    data = bytearray()
    data += b'RL TEST'.ljust(21)        # the title
    data += bytes([
        0x20,   # map mode: LoROM, slow
        0x00,   # cartridge type: ROM only, no RAM, no other chip
        0x05,   # ROM size: 1 << 5 KiB
        0x00,   # RAM size: none
        0x01,   # destination: North America, so a 60 Hz console
        0x00,   # licensee: none
        0x00,   # version
        0xFF, 0xFF, 0x00, 0x00,  # checksum complement and checksum, set later
    ])
    assert len(data) == 0x20
    return data


def cartridge():
    code, labels = program()
    assert len(code) <= 0x7FC0
    image = bytearray([0xFF]) * ROM_SIZE
    image[:len(code)] = code
    image[0x7FC0:0x7FE0] = header()
    # The vectors: $FFE0-$FFEF while the processor is in its own mode,
    # $FFF0-$FFFF in the 6502's, where $FFFC is where it starts.
    for offset in range(0x7FE0, 0x8000, 2):
        address = labels['reset'] if offset == 0x7FFC else labels['ignore']
        image[offset:offset + 2] = address.to_bytes(2, 'little')
    # The checksum is the sum of every byte. With a checksum and its
    # complement in place, those four bytes always add to $1FE, so the
    # sum taken with $FFFF and $0000 there is the final one.
    checksum = sum(image) & 0xFFFF
    image[0x7FDC:0x7FDE] = (checksum ^ 0xFFFF).to_bytes(2, 'little')
    image[0x7FDE:0x7FE0] = checksum.to_bytes(2, 'little')
    assert sum(image) & 0xFFFF == checksum
    return bytes(image)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
