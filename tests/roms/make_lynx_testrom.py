#!/usr/bin/env python3
"""Write a tiny Atari Lynx test program of our own.

The program fills the whole picture (160 x 102) with a checkerboard of two
pens, changes the pens' colours every frame from a frame counter and from the
buttons held, and plays a square tone whose pitch follows the same two
values. That is enough for a frontend test to tell whether picture, sound and
input reach the core and whether two runs with the same input give the same
frames.

The image is a BS93 file, the form in which Handy (the libretro core) takes a
program without a cartridge: a 10-byte header and the program after it.
Handy copies the file into RAM at the address the header names, less the
header's 10 bytes, and starts the processor at the header's first byte, which
is a branch over the rest of the header. The console's boot ROM, which
on a cartridge reads a loader that must be encrypted with Atari's key, never
runs: the program needs no key, no loader and no boot ROM, and as it takes no
interrupt it does not use the ROM's vectors either.

Handy runs a fixed number of the console's cycles per frame of its own
(266,666 of 16 MHz, at 60 frames a second), reads the buttons before them,
and hands the frontend the picture when the Lynx's frame timer ends a frame,
wherever in those cycles that comes. While the processor sleeps, Handy jumps
from one timer event to the next, so a frame of its own that runs out during a
sleep ends at the next timer event. The program uses this to keep the two
frames in step. Its frame is a little longer than Handy's: 105 lines of 159
us, 267,120 cycles. It sleeps only in the first line of each of its frames
and waits anywhere else without sleeping. Each of Handy's frames thus ends in
that first line, at a tick of the sound clock in it or at the line's end, and
the next one starts there with its buttons in: it runs out 454 cycles (28 us)
before the same point one frame later, which falls in the same line, asleep.
When that line ends the program reads the buttons, adds them up and sets the
colours and the tone. The picture is drawn from the fourth line on and handed
over when the frame ends, before Handy's frame does: a button held changes the
picture and the sound of the frame in which it is held. The frontend's frames
are then as long as the program's, which gives 801.4 samples a frame at 48 kHz
rather than 800.

Drawing the checkerboard keeps the processor awake for its first 312,756
cycles, past the end of Handy's first frame. The program's first frame is
one line short, so that Handy's second frame runs out 1,550 cycles after the
program's second end of frame, asleep, and the two are in step from Handy's
third frame on. Handy's first frame hands over a blank picture and the
program reads no buttons in it; in the second it reads them once the
checkerboard is drawn, and the upper lines of the picture still show the
colours Handy starts the pens with.

The checkerboard is made of squares 8 pixels wide and 6 lines tall, 20 by
17 of them, drawn once in pens 1 and 2; only the pens' colours change after.
A colour is four bits each of red, green and blue. Pen 1 follows the frame
counter with a bit flipped for each button held (blue and red take that byte,
green its top three bits, with Pause on the lowest), pen 2 the buttons held,
inverted (blue and red the pad, green Pause). Pen 1's green is never above 7
and pen 2's never below 14, so the two never take the same colour.

The tone is channel 1 of Mikey's four, a square wave: its shift register
feeds back its lowest bit alone, so the output turns over at each step. It is
clocked by channel 0, which is silent and steps once every 53 us, so that the
sound adds no timer event that moves against the program's lines (three
steps make a line). Channel 1 steps once every PITCH + 1 of those, which
gives 1e6 / (106 x (PITCH + 1)) Hz, from 1048 Hz down to 236 Hz. PITCH is
written every frame and the channels are never started again. The program
also adds up the buttons of every frame, so that a frame run with other
buttons leaves a difference in the machine's state that lasts: that is what a
rollback test compares.

BUTTONS is a word: in its low byte the pad as Suzy reads it, Up, Down, Left,
Right, Option 1, Option 2, B (the inner button) and A (the outer one) in bits
7 to 0, and in its high byte Pause in bit 0; 1 while held. Handy maps the
RetroPad's L to Option 1, R to Option 2 and Start to Pause, and keeps Select
for itself: it turns the picture.

usage: make_lynx_testrom.py <output.o>

SPDX-License-Identifier: MIT
"""
import sys

HEADER_SIZE = 10
LOAD = 0x0200            # where the program starts; its header is just below, in the stack's page, which the program does not use
FRAME_BUFFER = 0x2000    # the picture's 102 lines of 80 bytes, two pixels a byte, the left one in the high four bits
LINE_BYTES = 80
PICTURE_LINES = 102

# The addresses the program reads and writes, by name. The hardware's own
# names are in the comments. Addresses below $100 are reached in one byte.
NAMES = {
    # Suzy, read.
    'PAD': 0xFCB0,              # JOYSTICK: Up Down Left Right Option1 Option2 Inner Outer in bits 7 to 0, 1 while held
    'SWITCHES': 0xFCB1,         # SWITCHES: Pause in bit 0, 1 while held
    # Mikey: the timers that time the picture.
    'LINE_BACKUP': 0xFD00,      # TIM0BKUP: a line lasts this plus one counts
    'LINE_CONTROL': 0xFD01,     # TIM0CTLA: bit 7 lets the timer flag its end in FLAGS, then reload, count, and the clock
    'LINE_COUNT': 0xFD02,       # TIM0CNT
    'FRAME_BACKUP': 0xFD08,     # TIM2BKUP: a frame lasts this plus one lines
    'FRAME_CONTROL': 0xFD09,    # TIM2CTLA
    'FRAME_COUNT': 0xFD0A,      # TIM2CNT: lines left, less one, until the frame ends
    # Mikey: sound channels 0 and 1.
    'CLOCK_VOLUME': 0xFD20,     # AUD0VOL
    'CLOCK_BACKUP': 0xFD24,     # AUD0TBACK: a step every this plus one counts
    'CLOCK_CONTROL': 0xFD25,    # AUD0CTL: bit 4 reload, bit 3 count, bits 2-0 the clock (0 is 1 us, 7 the channel before)
    'TONE_VOLUME': 0xFD28,      # AUD1VOL: signed
    'TONE_FEEDBACK': 0xFD29,    # AUD1SHFTFB: which bits of the shift register feed back (bit 0 here)
    'TONE_SHIFT': 0xFD2B,       # AUD1L8SHFT: the shift register's low eight bits
    'TONE_BACKUP': 0xFD2C,      # AUD1TBACK
    'TONE_CONTROL': 0xFD2D,     # AUD1CTL
    'PANNING': 0xFD44,          # MPAN: 0, no channel's volume turned down on either side
    'CHANNELS_OFF': 0xFD50,     # MSTEREO: a bit set takes a channel off one side; 0, all on both
    # Mikey: the timers' flags, sleep, and the display.
    'FLAGS_CLEAR': 0xFD80,      # INTRST: a bit written 1 clears that timer's flag
    'FLAGS': 0xFD81,            # INTSET, read: a timer's bit is set when it ends, if its bit 7 allows it
    'SLEEP': 0xFD91,            # CPUSLEEP: a write puts the processor to sleep; Handy wakes it at the next timer event
    'DISPLAY_CONTROL': 0xFD92,  # DISPCTL: bit 3 colour, bit 2 four bits a pixel, bit 0 the display reading memory
    'PIXEL_BACKUP': 0xFD93,     # PBKUP: the screen's own timing, from the line's length
    'DISPLAY_LOW': 0xFD94,      # DISPADRL: where the picture is in memory
    'DISPLAY_HIGH': 0xFD95,     # DISPADRH
    'GREEN': 0xFDA0,            # GREEN0-F: pen n's green, in the low four bits of $FDA0 + n
    'BLUE_RED': 0xFDB0,         # BLUERED0-F: pen n's blue in the high four bits of $FDB0 + n, its red in the low four
    # RAM.
    'FRAMES': 0x00,             # the frame counter
    'BUTTONS': 0x01,            # a word: the buttons held, 1 while held, see above
    'TOTAL': 0x03,              # a word: BUTTONS added up over every frame
    'PITCH': 0x05,              # the tone's step, as written to TONE_BACKUP
    'POINTER': 0x06,            # a word: the line being drawn
    'LINES_LEFT': 0x08,         # lines left to draw
    'ROW_LINES': 0x09,          # lines left in the row of squares being drawn
    'ROW_FIRST': 0x0A,          # the byte of the row's first square: both its pixels in one pen
}

LINE_FLAG = 0x01               # timer 0's bit in FLAGS
FRAME_FLAG = 0x04              # timer 2's
LINE_US = 159                  # a line, in us: the console's usual 60-frame setting, which Handy gives a BS93 program too
FRAME_LINES = 105              # 102 lines of picture and 3 more; the display starts reading 3 lines after a frame ends
# The program's first frame is one line short. The program starts as Handy's
# first frame does and sets the timers 79 cycles of 16 MHz in, which ends its
# first frame at cycle 264,671 and its second at 531,791. Drawing the
# checkerboard keeps the processor awake past cycle 266,666, so Handy's first
# frame ends at once, at 266,674, and its second runs out at 533,340, asleep
# in the line after the program's second end of frame, and ends at the sound
# clock's next tick, 533,759. With 105 lines it would run out awake, before
# that end of frame, and the two would drift into step only after some 580
# frames.
FIRST_FRAME_LINES = 104
CLOCK_US = 53                  # the sound clock's step: a line is three of them
LOWEST_PITCH = 8               # PITCH runs from 8 to 39
TONE_LEVEL = 64                # half the loudest
SQUARE_BYTES = 4               # a square: 8 pixels wide
SQUARE_LINES = 6               # and 6 lines tall
PENS_1 = 0x11                  # a byte of two pixels in pen 1
PENS_1_TO_2 = 0x33             # that, exclusive-ored, turns pen 1's byte into pen 2's (0x22) and back


class Assembler:
    """Just enough 65C02 for this file, one instruction a line written the
    usual way: '#' for a number, an address or a name for a memory operand
    (in one byte when it is below $100), '(name),y' for the address held in
    a zero page word plus Y, 'a' for the accumulator, and a label for a jump
    or a branch. A name may be followed by '+1' for the byte after it."""

    # The opcode for each mnemonic and kind of operand.
    OPCODES = {
        'lda': {'#': 0xA9, 'zp': 0xA5, 'abs': 0xAD},
        'ldx': {'#': 0xA2},
        'ldy': {'#': 0xA0},
        'sta': {'zp': 0x85, 'abs': 0x8D, '(zp),y': 0x91},
        'stz': {'zp': 0x64, 'abs': 0x9C},
        'and': {'#': 0x29},
        'eor': {'#': 0x49, 'zp': 0x45},
        'adc': {'#': 0x69, 'zp': 0x65},
        'cpy': {'#': 0xC0},
        'inc': {'zp': 0xE6},
        'dec': {'zp': 0xC6},
        'lsr': {'a': 0x4A},
    }
    IMPLIED = {'sei': 0x78, 'cld': 0xD8, 'clc': 0x18, 'txs': 0x9A, 'iny': 0xC8}
    BRANCHES = {'bne': 0xD0, 'beq': 0xF0, 'bra': 0x80}

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label)

    def here(self):
        return LOAD + len(self.code)

    def label(self, name):
        assert name not in self.labels, name
        self.labels[name] = self.here()

    def emit(self, *values):
        self.code.extend(values)

    @staticmethod
    def number(text):
        """A number written '$1F' or '31', or a name, maybe with '+n' after it."""
        name, _, plus = text.partition('+')
        if name in NAMES:
            return NAMES[name] + (int(plus) if plus else 0)
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def __call__(self, line):
        """Assembles one instruction, such as 'sta SLEEP' or 'bne square'."""
        mnemonic, _, operand = line.partition(' ')
        operand = operand.strip()
        if mnemonic in self.IMPLIED:
            assert not operand, line
            self.emit(self.IMPLIED[mnemonic])
            return
        if mnemonic in self.BRANCHES:
            self.emit(self.BRANCHES[mnemonic])
            self.fixups.append((len(self.code), operand))
            self.emit(0)
            return
        modes = self.OPCODES[mnemonic]
        if operand == 'a':
            self.emit(modes['a'])
            return
        if operand.startswith('#'):
            value = self.number(operand[1:])
            assert 0 <= value < 0x100, line
            self.emit(modes['#'], value)
            return
        if operand.startswith('('):
            assert operand.endswith('),y'), line
            address = self.number(operand[1:-3])
            assert address < 0x100, line
            self.emit(modes['(zp),y'], address)
            return
        address = self.number(operand)
        mode = 'zp' if address < 0x100 and 'zp' in modes else 'abs'
        self.emit(modes[mode], address & 0xFF)
        if mode == 'abs':
            self.emit(address >> 8)

    def link(self):
        for offset, name in self.fixups:
            # A branch counts from the end of its instruction.
            distance = self.labels[name] - (LOAD + offset + 1)
            assert -128 <= distance <= 127, name
            self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program():
    a = Assembler()

    a.label('start')
    a('sei')                    # no interrupt is taken: the program reads the timers' flags itself
    a('cld')                    # binary arithmetic
    a('ldx #$FF')
    a('txs')

    # The display's timers, first, as the first end of frame is placed from
    # the program's start. A line lasts 159 us and a frame 105 lines, timer 2
    # counting timer 0's lines; bit 7 lets each set its flag in FLAGS when it
    # ends. Writing a timer's control starts its clock over, and its count
    # at 0 ends the next line at once.
    a(f'lda #{LINE_US - 1}')
    a('sta LINE_BACKUP')
    a('lda #$98')               # the flag, reload, count, a count each 1 us
    a('sta LINE_CONTROL')
    a('stz LINE_COUNT')
    a(f'lda #{FRAME_LINES - 1}')
    a('sta FRAME_BACKUP')
    a('lda #$9F')               # the flag, reload, count, a count each line of timer 0's
    a('sta FRAME_CONTROL')
    a(f'lda #{FIRST_FRAME_LINES - 1}')
    a('sta FRAME_COUNT')
    a('lda #41')                # the screen's own timing for lines of 159 us (Handy has no use for it)
    a('sta PIXEL_BACKUP')
    a(f'lda #${FRAME_BUFFER & 0xFF:02X}')
    a('sta DISPLAY_LOW')
    a(f'lda #${FRAME_BUFFER >> 8:02X}')
    a('sta DISPLAY_HIGH')
    a('lda #$0D')               # colour, four bits a pixel, the display reading memory
    a('sta DISPLAY_CONTROL')

    # The sound. Channel 0, silent, is the tone's clock: a step every 53 us,
    # three to a line. Channel 1 counts its steps and plays the tone, its
    # step set every frame.
    a('stz CHANNELS_OFF')
    a('stz PANNING')
    a('stz CLOCK_VOLUME')
    a(f'lda #{CLOCK_US - 1}')
    a('sta CLOCK_BACKUP')
    a('lda #$18')               # reload, count, a count each 1 us
    a('sta CLOCK_CONTROL')
    a(f'lda #{TONE_LEVEL}')
    a('sta TONE_VOLUME')
    a('lda #$01')
    a('sta TONE_FEEDBACK')      # the lowest bit alone fed back: it turns over at each step
    a('stz TONE_SHIFT')
    a(f'lda #{LOWEST_PITCH}')
    a('sta TONE_BACKUP')
    a('lda #$1F')               # reload, count, a count each step of channel 0's
    a('sta TONE_CONTROL')

    for name in ('FRAMES', 'BUTTONS', 'BUTTONS+1', 'TOTAL', 'TOTAL+1'):
        a(f'stz {name}')

    # The checkerboard, once, line by line from the top: each line is 20
    # squares of 4 bytes, pens 1 and 2 by turns, and every 6 lines the row
    # starts with the other pen.
    a(f'lda #${FRAME_BUFFER & 0xFF:02X}')
    a('sta POINTER')
    a(f'lda #${FRAME_BUFFER >> 8:02X}')
    a('sta POINTER+1')
    a(f'lda #{PICTURE_LINES}')
    a('sta LINES_LEFT')
    a(f'lda #{SQUARE_LINES}')
    a('sta ROW_LINES')
    a(f'lda #${PENS_1:02X}')
    a('sta ROW_FIRST')
    a.label('line')
    a('ldy #0')
    a('lda ROW_FIRST')
    a.label('square')
    for _ in range(SQUARE_BYTES):
        a('sta (POINTER),y')
        a('iny')
    a(f'eor #${PENS_1_TO_2:02X}')
    a(f'cpy #{LINE_BYTES}')
    a('bne square')
    a('clc')
    a('lda POINTER')
    a(f'adc #{LINE_BYTES}')
    a('sta POINTER')
    a('lda POINTER+1')
    a('adc #0')
    a('sta POINTER+1')
    a('dec ROW_LINES')
    a('bne same_row')
    a(f'lda #{SQUARE_LINES}')
    a('sta ROW_LINES')
    a('lda ROW_FIRST')
    a(f'eor #${PENS_1_TO_2:02X}')
    a('sta ROW_FIRST')
    a.label('same_row')
    a('dec LINES_LEFT')
    a('bne line')

    # Once per frame. The end of the frame is waited for awake, reading the
    # flag over and over: Handy's frame cannot end there between two timer
    # events, only after the cycles it is due. (The first time, the flag of
    # the end of frame that came while the checkerboard was drawn is still
    # set.)
    a.label('frame')
    a('lda FLAGS')
    a(f'and #${FRAME_FLAG:02X}')
    a('beq frame')
    a(f'lda #${FRAME_FLAG | LINE_FLAG:02X}')
    a('sta FLAGS_CLEAR')
    # The first line of the next frame is slept through, waking at each
    # timer event, the sound clock's as well, until the line ends. Handy's
    # frame ends in this line, at a tick of the sound clock in it or at the
    # line's end, and its next frame starts there with its buttons in.
    a.label('first_line')
    a('stz SLEEP')
    a('lda FLAGS')
    a(f'and #${LINE_FLAG:02X}')
    a('beq first_line')
    a('sta FLAGS_CLEAR')

    # The buttons, read once a frame, here, at the end of the frame's first
    # line: Handy's frame has begun, with its buttons.
    a('lda PAD')
    a('sta BUTTONS')
    a('lda SWITCHES')
    a('and #$01')
    a('sta BUTTONS+1')

    # The running total of the buttons: a frame run with other buttons
    # changes it for good.
    a('clc')
    a('lda TOTAL')
    a('adc BUTTONS')
    a('sta TOTAL')
    a('lda TOTAL+1')
    a('adc BUTTONS+1')
    a('sta TOTAL+1')

    a('inc FRAMES')

    # The colours, set before the display reads the picture's first line,
    # three lines on: pen 1 from the frame counter with a bit flipped for
    # each button held, pen 2 from the buttons held, inverted.
    a('lda FRAMES')
    a('eor BUTTONS')
    a('sta BLUE_RED+1')
    for _ in range(5):
        a('lsr a')
    a('eor BUTTONS+1')
    a('sta GREEN+1')            # 0 to 7: the top three bits, Pause on the lowest
    a('lda BUTTONS')
    a('eor #$FF')
    a('sta BLUE_RED+2')
    a('lda BUTTONS+1')
    a('eor #$0F')
    a('sta GREEN+2')            # 15, or 14 while Pause is held

    # The tone's step: the frame counter with a bit flipped for each button
    # held, the eight bits folded to five (the top three onto the bottom
    # three), plus 8. Only the step is written, so the tone goes on unbroken;
    # channel 1 takes it when it next starts a step.
    a('lda FRAMES')
    a('eor BUTTONS')
    a('eor BUTTONS+1')
    a('sta PITCH')
    for _ in range(5):
        a('lsr a')
    a('eor PITCH')
    a('and #$1F')
    a('clc')
    a(f'adc #{LOWEST_PITCH}')
    a('sta PITCH')
    a('sta TONE_BACKUP')
    a('bra frame')

    return a.link(), a.labels


def image():
    code, labels = program()
    assert labels['start'] == LOAD
    size = HEADER_SIZE + len(code)
    assert LOAD + len(code) <= FRAME_BUFFER
    header = bytes([
        0x80, HEADER_SIZE - 2,          # BRA over the rest of the header, to LOAD
        LOAD >> 8, LOAD & 0xFF,         # where the file's first byte after the header goes, high byte first
        size >> 8, size & 0xFF,         # how many of the file's bytes to copy, the header included
    ]) + b'BS93'
    return header + code


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(image())


if __name__ == '__main__':
    main()
