# Serialize changes to one shot's record. Keep the mutex inode stable across
# record replacements and acquire it only for the short transaction.
use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode O_NOFOLLOW O_EXLOCK);
use JSON::PP;
use Cwd qw(realpath);
use Time::HiRes qw(time sleep clock_gettime CLOCK_MONOTONIC);
use Errno qw(ENOENT EACCES EAGAIN EBUSY EWOULDBLOCK);

my ($storage, $root, $identity, $id, $operation, $token, $lease, $detail, $source, $source_id, $part_id) = @ARGV;
die "Invalid processing job" unless $id =~ /^[a-f0-9]{64}$/ && $token =~ /^[a-f0-9-]{36}$/;
chdir($root) && realpath('.') eq $root or die "Library moved";
my @root = stat('.');
die "Library replaced" unless "$root[0]:$root[1]" eq $identity;
my $prefix = "$id.processing";
my $path = "$prefix.json";
sub read_record {
    my $in;
    unless (sysopen($in, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
        return undef if $! == ENOENT;
        die "Read processing record: $!";
    }
    die "Invalid processing record" unless -f $in;
    # Darwin F_NOCACHE from sys/fcntl.h. A second SMB client can otherwise
    # read up to the old EOF after the writer has atomically replaced the file.
    if ($storage eq 'smb') { fcntl($in, 48, 1) or die "Read uncached processing record: $!"; }
    my $bytes = '';
    while (length($bytes) <= 65536) {
        my $count = sysread($in, $bytes, 65537 - length($bytes), length($bytes));
        die "Read processing record: $!" unless defined $count;
        last unless $count;
    }
    die "Invalid processing record" unless length($bytes) && length($bytes) <= 65536;
    return $bytes;
}
if ($operation eq 'read') {
    print read_record() // '';
    exit;
}
my $mutex;
my $deadline = clock_gettime(CLOCK_MONOTONIC) + 3;
while (!sysopen($mutex, ".$prefix.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0600)) {
    my $reason = "$!";
    # SMB may report a sharing violation as access denied. Only wait to open
    # the mutex. Once acquired, execute the requested mutation exactly once.
    die "Cannot open this shot's processing lock for exclusive access: $reason\n"
        unless ($! == EACCES || $! == EAGAIN || $! == EBUSY || $! == EWOULDBLOCK)
            && clock_gettime(CLOCK_MONOTONIC) < $deadline;
    sleep(0.04 + rand(0.06));
}
die "Invalid processing lock" unless -f $mutex && (stat($mutex))[3] == 1;
my $record = { version => 1, requests => {} };
my $bytes = read_record();
if (defined $bytes) {
    $record = decode_json($bytes);
    die "Invalid processing record" unless $record->{version} == 1 && ref($record->{requests}) eq 'HASH';
}

my $now = time * 1000;
my $claim = $record->{claim};
my $live = $claim && $claim->{until} > $now;
my $owns = $live && $claim->{token} eq $token;
my $changed = 1;
my $ok = 1;
for my $request (keys %{$record->{requests}}) {
    delete $record->{requests}{$request} if $record->{requests}{$request} <= $now;
}
if ($operation eq 'request') { $record->{requests}{$token} = $now + $lease; }
elsif ($operation eq 'withdraw') { $changed = exists $record->{requests}{$token}; delete $record->{requests}{$token}; }
elsif ($operation eq 'queue') {
    if ($live) { $changed = 0; }
    else { delete $record->{error}; delete $record->{claim}; }
}
elsif ($operation eq 'claim') {
    if ($live || lstat("$id.proxy.mov") || !-f "$id.metadata.json") { $ok = $changed = 0; }
    else { $record->{claim} = { token => $token, until => $now + $lease }; delete $record->{error}; }
}
elsif (!$owns) { $ok = $changed = 0; }
elsif ($operation eq 'renew') {
    $claim->{until} = $now + $lease;
    $claim->{percent} = 0 + $detail if defined($detail) && $detail =~ /^(?:[0-9]{1,2}|100)$/;
}
elsif ($operation eq 'publish') {
    die "Invalid Library source" unless $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
    my $part = "$prefix.$token.partial";
    for my $file ([$source, $source_id], [$part, $part_id]) {
        my @st = lstat($file->[0]);
        die "Library media changed" unless @st && S_ISREG($st[2]) && "$st[0]:$st[1]:$st[7]" eq $file->[1];
    }
    die "Library shot changed" unless -f "$id.metadata.json" && !-l "$id.metadata.json" && !lstat("$id.proxy.mov") && $! == ENOENT;
    rename($part, "$id.proxy.mov") or die "Publish Library proxy: $!";
    delete $record->{claim}; delete $record->{error}; $record->{requests} = {};
}
elsif ($operation eq 'release' || $operation eq 'fail') {
    delete $record->{claim};
    $record->{error} = $detail if $operation eq 'fail';
} else { die "Unknown processing operation"; }

if ($operation eq 'publish' && $ok) {
    # A published proxy is the durable completion record.
    unlink($path) or die "Remove completed processing record: $!";
} elsif ($changed) {
    my $tmp = "$prefix.$token.$$.tmp";
    sysopen(my $out, $tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die "Stage processing record: $!";
    print {$out} encode_json($record) or die "Write processing record: $!";
    close($out) or die "Close processing record: $!";
    rename($tmp, $path) or die "Publish processing record: $!";
}
print $ok;
