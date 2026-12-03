# Serialize changes to one shot's record. Keep the mutex inode stable across
# record replacements and acquire it only for the short transaction.
use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode O_NOFOLLOW O_EXLOCK O_SHLOCK);
use JSON::PP;
use Cwd qw(realpath);
use Time::HiRes qw(time sleep clock_gettime CLOCK_MONOTONIC);
use Errno qw(ENOENT EACCES EAGAIN EBUSY EWOULDBLOCK);

my ($storage, $root, $identity, $id, $kind, $operation, $token, $lease, $detail, $source, @file_args) = @ARGV;
die "Invalid processing job" unless $id =~ /^[a-f0-9]{64}$/ && $token =~ /^[a-f0-9-]{36}$/;
chdir($root) && realpath('.') eq $root or die "Library moved";
my @root = stat('.');
die "Library replaced" unless "$root[0]:$root[1]" eq $identity;
die "Invalid processing kind" unless $kind eq 'proxy' || $kind eq 'transcript';
my $prefix = $kind eq 'proxy' ? "$id.processing" : "$id.transcribing";
my $output = $kind eq 'proxy' ? "$id.proxy.mov" : "$id.transcript.json";
my $path = "$prefix.json";
sub read_record {
    my ($name) = @_;
    my $in;
    unless (sysopen($in, $name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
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
    print read_record($path) // '';
    exit;
}
sub processing_lock {
    my ($name) = @_;
    my $mutex;
    my $deadline = clock_gettime(CLOCK_MONOTONIC) + 3;
    while (!sysopen($mutex, $name, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0600)) {
        my $reason = "$!";
        die "Cannot open this shot's processing lock for exclusive access: $reason\n"
            unless ($! == EACCES || $! == EAGAIN || $! == EBUSY || $! == EWOULDBLOCK)
                && clock_gettime(CLOCK_MONOTONIC) < $deadline;
        sleep(0.04 + rand(0.06));
    }
    die "Invalid processing lock" unless -f $mutex && (stat($mutex))[3] == 1;
    return $mutex;
}

# Transfers share a read-only lock on the Library original. Reprocess holds the
# exclusive counterpart while checking the reviewed files and clearing results.
if ($operation eq 'use-source' || $operation eq 'review-reset' || $operation eq 'reset') {
    die "Invalid Library source" unless $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
    my $mode = $operation eq 'use-source' ? O_SHLOCK : O_EXLOCK;
    my $deadline = clock_gettime(CLOCK_MONOTONIC) + 3;
    my $original;
    while (!sysopen($original, $source, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | $mode)) {
        my $contended = $! == EAGAIN || $! == EBUSY || $! == EWOULDBLOCK;
        die "Cannot open Library source: $!\n" unless $contended || $! == EACCES;
        if (clock_gettime(CLOCK_MONOTONIC) >= $deadline) {
            die "Access to the Library source was denied. Check the file permissions.\n" unless $contended;
            print STDERR "Library source is busy. Close any other preview of this shot or wait for an active transfer to finish, then review again.\n";
            exit 75;
        }
        sleep(0.05);
    }
    my @held = stat($original);
    my @named = lstat($source);
    die "Invalid Library original" unless @held && S_ISREG($held[2]) && @named
        && "$held[0]:$held[1]" eq "$named[0]:$named[1]";
    die "Invalid Library original" if $operation ne 'use-source' && $held[3] != 1;
    if ($operation eq 'use-source') {
        $| = 1;
        print "ready\n";
        # Closing stdin (also on parent exit) releases the lock.
        my $unused;
        sysread(STDIN, $unused, 1);
        exit;
    }
    my @locks;
    if ($operation eq 'reset') {
        @locks = map { processing_lock(".$id.$_.lock") } qw(processing transcribing);
    }
    my @results = map { "$id.$_" } qw(proxy.mov transcript.json processing.json transcribing.json);
    sub reviewed_identity {
        my ($name) = @_;
        my @st = Time::HiRes::lstat($name);
        return undef if !@st && $! == ENOENT;
        die "Invalid Library file: $name" unless @st && S_ISREG($st[2]) && $st[3] == 1;
        return join(':', @st[0,1,7], sprintf("%.9f", $st[9]), ($storage eq 'smb' ? () : sprintf("%.9f", $st[10])));
    }
    my @snapshot = map { reviewed_identity($_) } ($source, "$id.metadata.json", @results);
    die "Library shot changed. Review again." unless defined $snapshot[0] && defined $snapshot[1]
        && index($snapshot[0], "$held[0]:$held[1]:") == 0;
    for my $name (@results[2,3]) {
        my $data = read_record($name);
        next unless defined $data;
        my $r = decode_json($data);
        die "Invalid processing record" unless $r->{version} == 1 && ref($r->{requests}) eq 'HASH';
        my $now = time * 1000;
        die "Shot is in use. Wait for processing or Export to finish.\n"
            if ($r->{claim} && $r->{claim}{until} > $now) || grep { $_ > $now } values %{$r->{requests}};
    }
    my $snapshot = encode_json(\@snapshot);
    if ($operation eq 'review-reset') { print $snapshot; exit; }
    die "Library files changed. Review Reprocess Shots again.\n" unless $snapshot eq $detail;
    my %clear;
    die "Choose results to reprocess" unless @file_args;
    for my $selected (@file_args) {
        die "Invalid processing selection" unless $selected eq 'proxy' || $selected eq 'transcript';
        my @files = $selected eq 'proxy' ? @results[0,2] : @results[1,3];
        @clear{@files} = (1, 1);
    }
    for my $i (0..$#results) {
        next unless $clear{$results[$i]};
        my $expected = $snapshot[$i + 2];
        next unless defined $expected;
        die "Library file changed. Review again." unless (reviewed_identity($results[$i]) // '') eq $expected;
        unlink($results[$i]) or die "Could not clear $results[$i]: $!";
    }
    print "1";
    exit;
}
my $mutex = processing_lock(".$prefix.lock");
my $record = { version => 1, requests => {} };
my $bytes = read_record($path);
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
    # The scan can predate another Worker's publication or queue entry.
    my @result = lstat($output);
    die "Inspect Library result: $!" unless @result || $! == ENOENT;
    if (@result) { $ok = $changed = 0; }
    elsif ($live || (defined $bytes && !$claim && !$record->{error})) { $changed = 0; }
    else { delete $record->{error}; delete $record->{claim}; }
}
elsif ($operation eq 'claim') {
    if ($live || lstat($output) || !-f "$id.metadata.json") { $ok = $changed = 0; }
    else { $record->{claim} = { token => $token, until => $now + $lease }; delete $record->{error}; }
}
elsif (!$owns) { $ok = $changed = 0; }
elsif ($operation eq 'renew') {
    $claim->{until} = $now + $lease;
    $claim->{percent} = 0 + $detail if defined($detail) && $detail =~ /^(?:[0-9]{1,2}|100)$/;
}
elsif ($operation eq 'publish') {
    my ($source_id, $part_id) = @file_args;
    die "Invalid Library source" unless $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
    my $part = "$prefix.$token.partial";
    for my $file ([$source, $source_id], [$part, $part_id]) {
        my @st = lstat($file->[0]);
        die "Library media changed" unless @st && S_ISREG($st[2]) && "$st[0]:$st[1]:$st[7]" eq $file->[1];
    }
    die "Library shot changed" unless -f "$id.metadata.json" && !-l "$id.metadata.json" && !lstat($output) && $! == ENOENT;
    rename($part, $output) or die "Publish Library result: $!";
    delete $record->{claim}; delete $record->{error}; $record->{requests} = {};
}
elsif ($operation eq 'release' || $operation eq 'fail') {
    delete $record->{claim};
    $record->{error} = $detail if $operation eq 'fail';
} else { die "Unknown processing operation"; }

if ($operation eq 'publish' && $ok) {
    # The published result is the durable completion record.
    unlink($path) or die "Remove completed processing record: $!";
} elsif ($changed) {
    my $tmp = "$prefix.$token.$$.tmp";
    sysopen(my $out, $tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die "Stage processing record: $!";
    print {$out} encode_json($record) or die "Write processing record: $!";
    close($out) or die "Close processing record: $!";
    unless (rename($tmp, $path)) {
        if ($operation eq 'queue' && $storage eq 'smb' && ($! == ENOENT || $! == EBUSY)) {
            print STDERR "Could not publish the $kind queue record on the Library share: $!\n";
            exit 76;
        }
        die "Publish processing record: $!";
    }
}
print $ok;
